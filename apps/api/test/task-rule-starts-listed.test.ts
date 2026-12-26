// Task rules start from every change (lib/task-rules.ts). This test lists all
// places that write a task's status, make a task or give one to somebody, and
// fails when a place neither starts the rules in its own transaction (or,
// without one, its own function) nor stands below with the reason why it does
// not.
// Run: pnpm --filter @deft/api test test/task-rule-starts-listed.test.ts
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const src = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'src');
/** Seeds and repair scripts an operator runs by hand. */
const SKIPPED = new Set(['scripts']);
const STARTS = 'startTaskRules';

/** `file > function`: how many of its writes start no rule, and why. */
const NO_RULES: Record<string, [writes: number, why: string]> = {
  'workers/handlers/workflow-execute.ts > handleWorkflowExecute': [1, 'the steps of a rule never start rules'],
  'lib/task-imports.ts > writeTaskImport': [2, 'imported tasks do not start rules'],
  'routes/task-templates.ts > POST /:id/apply-template': [1, 'tasks from a template do not start rules'],
  'lib/workspace-plan-import.ts > executeWorkspacePlanImport': [1, 'imported tasks do not start rules'],
  'lib/task-place.ts > writeMovedPlaces': [1, 'only the place on the board changes'],
  'lib/agent-ownership.ts > transferTasks': [3, 'the same agent keeps its tasks under a new account'],
  'routes/tasks.ts > PATCH /:id': [1, 'the write without a transaction is only for an edit of neither status nor assignee'],
  'lib/mcp-tools/human/domains/tasks.ts > humanTaskUpdate': [1, 'the write without a transaction is only for an edit of neither status nor assignee'],
  'lib/mcp-tools/writes.ts > executeTaskUpdate': [1, 'one write for both: the transaction it is handed to starts them, and without one it is only for an edit of neither status nor assignee'],
};

type Write = { at: string; line: number; columns: string[] | null; starts: boolean };

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return dir === src && SKIPPED.has(entry.name) ? [] : files(path);
    return entry.name.endsWith('.ts') ? [path] : [];
  });
}

/** The columns an object literal names; null when it can hold any (a variable or a spread). */
function columnsOf(arg: ts.Expression | undefined): string[] | null {
  if (!arg || !ts.isObjectLiteralExpression(arg)) return null;
  const names: string[] = [];
  for (const property of arg.properties) {
    if (ts.isSpreadAssignment(property) || !property.name) return null;
    names.push(property.name.getText());
  }
  return names;
}

const isFunction = (node: ts.Node): node is ts.FunctionLikeDeclaration =>
  ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node) || ts.isMethodDeclaration(node);
/** Whether a function calls `name` itself, not in a function or transaction inside it. */
const calls = (node: ts.Node, name: string): boolean => {
  if (ts.isCallExpression(node) && node.expression.getText() === name) return true;
  return ts.forEachChild(node, (child) => (!isFunction(child) && calls(child, name)) || undefined) ?? false;
};
const isTransaction = (node: ts.Node): boolean =>
  ts.isCallExpression(node.parent) && node.parent.expression.getText().endsWith('.transaction');

export function taskWrites(path: string, text: string): Write[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const file = relative(src, path).replaceAll('\\', '/');
  const writes: Write[] = [];
  const add = (node: ts.Node, columns: string[] | null) => {
    // Rules started elsewhere, in another branch or after the transaction, are
    // not those of this change, or could be lost.
    const around: ts.FunctionLikeDeclaration[] = [];
    for (let up: ts.Node | undefined = node; up; up = up.parent) if (isFunction(up)) around.push(up);
    const owner = around.find(isTransaction) ?? around[0];
    const starts = owner !== undefined && calls(owner, STARTS);
    let named = 'top level';
    for (let up: ts.Node | undefined = node; up; up = up.parent) {
      if (!isFunction(up)) continue;
      const call: ts.Node | undefined = up.parent && ts.isCallExpression(up.parent) ? up.parent : undefined;
      if (ts.isFunctionDeclaration(up) && up.name) { named = up.name.text; break; }
      const route: string | undefined = call && /Routes\.(get|post|put|patch|delete)$/.test((call as ts.CallExpression).expression.getText())
        ? `${(call as ts.CallExpression).expression.getText().split('.').pop()!.toUpperCase()} ${((call as ts.CallExpression).arguments[0] as ts.StringLiteral).text}` : undefined;
      if (route) { named = route; break; }
    }
    writes.push({ at: `${file} > ${named}`, line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1, columns, starts });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      const table = node.arguments[0]?.getText();
      if (method === 'update' && table === 'tasks') {
        const set = node.parent && ts.isPropertyAccessExpression(node.parent) && ts.isCallExpression(node.parent.parent) ? node.parent.parent : undefined;
        assert.ok(set && (node.parent as ts.PropertyAccessExpression).name.text === 'set', `${file}: an update of tasks is read only as .update(tasks).set(…)`);
        const columns = columnsOf(set.arguments[0]);
        if (columns === null || WATCHED.some((column) => columns.includes(column))) add(node, columns);
      }
      if (METHODS_THAT_MAKE.some(([name, of]) => method === name && table === of)) add(node, null);
    }
    // Another name for the table would hide its writes from this test.
    if (ts.isImportSpecifier(node) && node.propertyName && ['tasks', 'taskAssignees'].includes(node.propertyName.text)) {
      assert.fail(`${file}: import ${node.propertyName.text} under its own name`);
    }
    if ((ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node) || ts.isStringLiteral(node))
      && RAW_WRITE.test(node.getText())
      && !/\bupdate\s+tasks\s+set\s+embedding\s*=/i.test(node.getText())) add(node, null);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return writes;
}

/** A write in SQL text, with the table's name or its Drizzle object. */
const RAW_TABLE = String.raw`(public\.)?("?(tasks|task_assignees)"?|\$\{(tasks|taskAssignees)\})`;
const RAW_WRITE = new RegExp(String.raw`\bupdate\s+${RAW_TABLE}(\s+(as\s+)?\w+)?\s+set\b|\binsert\s+into\s+${RAW_TABLE}`, 'i');
/** Columns whose change a rule can start from. */
const WATCHED = ['status', 'assignee_id'];
const METHODS_THAT_MAKE: Array<[string, string]> = [['insert', 'tasks'], ['insert', 'taskAssignees'], ['update', 'taskAssignees']];

test('every place that changes a task starts the task rules', () => {
  const writes = files(src).flatMap((path) => taskWrites(path, readFileSync(path, 'utf8')));
  assert.ok(writes.length >= 24, `only ${writes.length} writes were found`);
  const silent: Record<string, number[]> = {};
  for (const write of writes) if (!write.starts) (silent[write.at] ??= []).push(write.line);
  const wrong = Object.entries(silent).filter(([at, lines]) => lines.length !== NO_RULES[at]?.[0]).map(([at, lines]) => `${at} (line ${lines.join(', ')})`);
  assert.deepEqual(wrong, [], 'call startTaskRules in the same transaction, or list the place in NO_RULES with the number of its writes and the reason');
  assert.deepEqual(Object.keys(NO_RULES).filter((at) => !silent[at]), [], 'NO_RULES names places that no longer exist');
});

test('a new place that does not start them is found', () => {
  const path = join(src, 'lib/new-place.ts');
  const found = (body: string) => taskWrites(path, `import { tasks } from '@deft/db/schema';\nexport async function close() { ${body} }`).map(({ at, starts }) => ({ at, starts }));
  const at = 'lib/new-place.ts > close';
  assert.deepEqual(found(`await db.update(tasks).set({ status: 'done' });`), [{ at, starts: false }]);
  assert.deepEqual(found('await db.update(tasks).set(changes);'), [{ at, starts: false }]);
  assert.deepEqual(found("await db.execute(sql`UPDATE tasks SET status = 'done'`);"), [{ at, starts: false }]);
  assert.deepEqual(found(`await db.insert(tasks).values(rows);`), [{ at, starts: false }]);
  assert.deepEqual(found(`await db.insert(taskAssignees).values(rows);`), [{ at, starts: false }]);
  assert.deepEqual(found(`await db.update(tasks).set({ assignee_id: null });`), [{ at, starts: false }]);
  assert.deepEqual(found("await db.execute(sql`UPDATE ${tasks} SET status = 'done'`);"), [{ at, starts: false }]);
  assert.deepEqual(found(`await db.update(tasks).set({ title: 'x' }); throw Error('Could not update tasks');`), []);
  assert.deepEqual(found(`await db.transaction(async (tx) => { await tx.update(tasks).set({ status: 'done' }); await startTaskRules(tx, x); });`), [{ at, starts: true }]);
  assert.deepEqual(found(`await db.transaction(async (tx) => { await tx.update(tasks).set({ status: 'done' }); }); await startTaskRules(db, x);`), [{ at, starts: false }]);
  assert.deepEqual(found(`if (x) { await db.transaction(async (tx) => { await tx.update(tasks).set({ status: 'done' }); await startTaskRules(tx, x); }); } else { await db.update(tasks).set(changes); }`),
    [{ at, starts: true }, { at, starts: false }], 'a second branch that does not');
  assert.deepEqual(found(`const write = (e) => e.update(tasks).set(changes); await db.transaction(async (tx) => { await write(tx); await startTaskRules(tx, x); });`), [{ at, starts: false }]);
});
