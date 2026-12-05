import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import test from 'node:test';
import ts from 'typescript';

/**
 * P3 allowlist test: EVERY raw Socket.io `org:<id>` emit in `apps/api/src/`
 * must be on this reviewed allowlist.
 *
 * Adding a new raw `org:` emit without review fails this test. Prefer
 * audience-routed helpers (`emitToVisiblePeople`, `emitTaskAgentProgress`,
 * `emitOrgTaskEvent`, `emitToUser`) instead of raw `io.to('org:...')`.
 */
const REVIEWED_ORG_EMITS: Readonly<Record<string, ReadonlySet<string>>> = {
  // Org task events intercepted and narrowed to id-only + guest-filtered by routeOrgAudiencePacket in socket.ts
  'lib/agent-actions.ts': new Set(['task:created', 'task:updated']),
  'socket.ts': new Set([
    // emitOrgTaskEvent emits id-only task events routed by routeOrgAudiencePacket
    '__dynamic_org_task_event__',
    // O-N3: ids only (`huddle_id`, `space_id`)
    'huddle:ended',
  ]),
  // O-N3: ids only (`id`)
  'routes/spaces.ts': new Set(['space:created', 'space:deleted']),
  // O-N2: tracked for P8 (will move to emitToVisiblePeople in P8)
  'lib/agent-channel.ts': new Set(['agent:presence']),
  'workers/handlers/agent-employee-heartbeat.ts': new Set(['agent:heartbeat:turn']),
};

const FORBIDDEN_RAW_ORG_EVENTS = new Set([
  'user:status_changed',
  'task:agent_progress',
]);

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      out.push(...walkTsFiles(full));
    } else if (entry.endsWith('.ts') && !entry.endsWith('.test.ts') && !entry.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

type OrgEmitFinding = {
  file: string;
  line: number;
  eventKey: string;
  literalEvent: string | null;
};

function unwrapParens(node: ts.Expression): ts.Expression {
  let cur = node;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isNonNullExpression(cur) ||
    ts.isSatisfiesExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

function expressionContainsOrgRoom(
  expr: ts.Expression,
  bindings: ReadonlyMap<string, ts.Expression[]>,
  visited = new Set<string>(),
): boolean {
  const node = unwrapParens(expr);

  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text.startsWith('org:');
  }

  if (ts.isTemplateExpression(node)) {
    return node.head.text.startsWith('org:');
  }

  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    // Check left operand (e.g. 'org:' + orgId or prefix + ...)
    return expressionContainsOrgRoom(node.left, bindings, visited);
  }

  if (ts.isArrayLiteralExpression(node)) {
    return node.elements.some((el) => {
      if (ts.isSpreadElement(el)) return expressionContainsOrgRoom(el.expression, bindings, visited);
      return expressionContainsOrgRoom(el, bindings, visited);
    });
  }

  if (ts.isConditionalExpression(node)) {
    return (
      expressionContainsOrgRoom(node.whenTrue, bindings, visited) ||
      expressionContainsOrgRoom(node.whenFalse, bindings, visited)
    );
  }

  if (ts.isIdentifier(node)) {
    const name = node.text;
    if (visited.has(name)) return false;
    visited.add(name);
    const defs = bindings.get(name);
    if (!defs) return false;
    return defs.some((def) => expressionContainsOrgRoom(def, bindings, visited));
  }

  return false;
}

/**
 * Scan TypeScript source using the TS AST for any Socket.io `.to(...)` / `.in(...)`
 * fluent chain targeting an `org:` room (including variables, arrays, `+`
 * concatenation, template literals, and arbitrary-length fluent chains).
 */
export function scanRawOrgEmits(source: string, relFile: string): OrgEmitFinding[] {
  const sf = ts.createSourceFile(relFile, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

  // Collect variable initializers and assignments so `.to(room)` / `.in(rooms)` resolves.
  const bindings = new Map<string, ts.Expression[]>();
  const addBinding = (name: string, expr: ts.Expression) => {
    const list = bindings.get(name) ?? [];
    list.push(expr);
    bindings.set(name, list);
  };

  const collectBindings = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      addBinding(node.name.text, node.initializer);
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(node.left)
    ) {
      addBinding(node.left.text, node.right);
    }
    ts.forEachChild(node, collectBindings);
  };
  collectBindings(sf);

  const findings: OrgEmitFinding[] = [];

  const chainTargetsOrgRoom = (
    receiver: ts.Expression,
    visitedIds = new Set<string>(),
  ): boolean => {
    let cur = unwrapParens(receiver);
    while (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) {
      const stepName = cur.expression.name.text;
      if ((stepName === 'to' || stepName === 'in') && cur.arguments.length >= 1) {
        if (cur.arguments.some((arg) => expressionContainsOrgRoom(arg, bindings))) {
          return true;
        }
      }
      cur = unwrapParens(cur.expression.expression);
    }
    if (ts.isIdentifier(cur) && !visitedIds.has(cur.text)) {
      visitedIds.add(cur.text);
      const defs = bindings.get(cur.text);
      if (defs?.some((def) => chainTargetsOrgRoom(def, visitedIds))) {
        return true;
      }
    }
    return false;
  };

  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const methodName = node.expression.name.text;
      if (methodName === 'emit' && node.arguments.length >= 1) {
        // Walk back up the fluent chain (including split-statement room targets)
        const targetsOrgRoom = chainTargetsOrgRoom(node.expression.expression);

        if (targetsOrgRoom) {
          const firstArg = unwrapParens(node.arguments[0]!);
          let literalEvent: string | null = null;
          let eventKey: string;
          if (ts.isStringLiteral(firstArg) || ts.isNoSubstitutionTemplateLiteral(firstArg)) {
            literalEvent = firstArg.text;
            eventKey = firstArg.text;
          } else if (ts.isIdentifier(firstArg) && relFile === 'socket.ts' && firstArg.text === 'event') {
            eventKey = '__dynamic_org_task_event__';
          } else {
            eventKey = `<dynamic:${firstArg.getText(sf)}>`;
          }
          const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          findings.push({ file: relFile, line: line + 1, eventKey, literalEvent });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  return findings;
}

test('P3: AST allowlist scanner catches variable rooms, array rooms, concatenation, and long chains', () => {
  const fixture = `
    const room = \`org:\${orgId}\`;
    io.to(room).emit('user:status_changed', { user_id: 'u1' });

    const rooms = ['org:' + orgId];
    io.in(rooms).emit('task:agent_progress', { task_id: 't1' });

    io.in(['org:literal']).emit('unreviewed:array_event', {});

    io.to(\`org:\${orgId}\`)
      .except('some-very-long-room-name-that-pushes-the-fluent-chain-past-one-hundred-and-sixty-characters-easily-1234567890-abcdefghijklmnopqrstuvwxyz')
      .timeout(5000)
      .emit('unreviewed:long_chain', {});

    const target = io.to(\`org:\${orgId}\`);
    target.emit('unreviewed:split_target', {});

    // Safe non-org emits must not trigger findings
    io.to(\`org-members:\${orgId}\`).emit('app:changed', {});
    io.to(\`space:\${spaceId}\`).emit('message:new', {});
  `;
  const detected = scanRawOrgEmits(fixture, 'fixture.ts').map((f) => f.eventKey);
  assert.deepEqual(detected, [
    'user:status_changed',
    'task:agent_progress',
    'unreviewed:array_event',
    'unreviewed:long_chain',
    'unreviewed:split_target',
  ]);
});

test('P3: every raw org:<id> socket emit in apps/api/src is on the reviewed allowlist', () => {
  const srcRoot = resolve(process.cwd(), 'src');
  const files = walkTsFiles(srcRoot);
  assert.ok(files.length > 20, `expected API source files under ${srcRoot}`);

  const violations: string[] = [];

  for (const file of files) {
    const rel = relative(srcRoot, file).replace(/\\/g, '/');
    const source = readFileSync(file, 'utf8');
    for (const finding of scanRawOrgEmits(source, rel)) {
      if (finding.literalEvent && FORBIDDEN_RAW_ORG_EVENTS.has(finding.literalEvent)) {
        violations.push(
          `${finding.file}:${finding.line} emits forbidden raw org: event "${finding.literalEvent}" — use audience-routed emitter instead`,
        );
        continue;
      }

      const allowed = REVIEWED_ORG_EMITS[finding.file];
      if (!allowed || !allowed.has(finding.eventKey)) {
        violations.push(`${finding.file}:${finding.line} emits unreviewed raw org: event "${finding.eventKey}"`);
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Unreviewed raw org: socket emits found:\n${violations.map((v) => `  - ${v}`).join('\n')}`,
  );
});
