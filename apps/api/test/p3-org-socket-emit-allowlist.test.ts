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
  // The workspace's own name and logo address, which GET /api/auth/me gives every person in it, guests included
  'lib/workspace-identity.ts': new Set(['workspace:updated']),
  // O-N3: ids only (`id`)
  'routes/spaces.ts': new Set(['space:created', 'space:deleted']),
};

const FORBIDDEN_RAW_ORG_EVENTS = new Set([
  'user:status_changed',
  'task:agent_progress',
  'agent:presence',
  'agent:heartbeat:turn',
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

type StringCandidate = {
  prefix: string;
  complete: boolean;
};

const MAX_CANDIDATES = 32;

function combineCandidates(left: StringCandidate[], right: StringCandidate[]): StringCandidate[] {
  const out: StringCandidate[] = [];
  const seen = new Set<string>();
  const push = (cand: StringCandidate) => {
    if (out.length >= MAX_CANDIDATES) return;
    const key = `${cand.complete ? '1' : '0'}:${cand.prefix}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(cand);
    }
  };
  for (const l of left) {
    if (!l.complete) {
      push({ prefix: l.prefix, complete: false });
      continue;
    }
    for (const r of right) {
      push({ prefix: l.prefix + r.prefix, complete: r.complete });
    }
  }
  return out;
}

type ScopedBindingLookup = (useNode: ts.Node, name: string) => { exprs: ts.Expression[]; isDynamic: boolean };

function isFunctionLike(
  node: ts.Node,
): node is ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction | ts.MethodDeclaration {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node)
  );
}

function bindingNameDeclares(bindingName: ts.BindingName, name: string): boolean {
  if (ts.isIdentifier(bindingName)) {
    return bindingName.text === name;
  }
  if (ts.isObjectBindingPattern(bindingName)) {
    return bindingName.elements.some((el) => bindingNameDeclares(el.name, name));
  }
  if (ts.isArrayBindingPattern(bindingName)) {
    return bindingName.elements.some((el) => !ts.isOmittedExpression(el) && bindingNameDeclares(el.name, name));
  }
  return false;
}

function isAssignmentOperatorKind(kind: ts.SyntaxKind): boolean {
  return kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment;
}

function assignmentTargetWrites(expr: ts.Expression, name: string): boolean {
  const target = unwrapParens(expr);
  if (ts.isIdentifier(target)) {
    return target.text === name;
  }
  if (ts.isObjectLiteralExpression(target)) {
    return target.properties.some((prop) => {
      if (ts.isShorthandPropertyAssignment(prop)) return prop.name.text === name;
      if (ts.isPropertyAssignment(prop)) return assignmentTargetWrites(prop.initializer, name);
      if (ts.isSpreadAssignment(prop)) return assignmentTargetWrites(prop.expression, name);
      return false;
    });
  }
  if (ts.isArrayLiteralExpression(target)) {
    return target.elements.some((el) => {
      if (ts.isOmittedExpression(el)) return false;
      const inner = ts.isSpreadElement(el) ? el.expression : el;
      return assignmentTargetWrites(inner, name);
    });
  }
  if (ts.isBinaryExpression(target) && target.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
    return assignmentTargetWrites(target.left, name);
  }
  return false;
}

function statementListDeclares(statements: readonly ts.Statement[], name: string): boolean {
  for (const stmt of statements) {
    if (ts.isVariableStatement(stmt)) {
      if (stmt.declarationList.declarations.some((d) => bindingNameDeclares(d.name, name))) {
        return true;
      }
    } else if (
      (ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) &&
      stmt.name?.text === name
    ) {
      return true;
    }
  }
  return false;
}

function getScopeStatements(scopeNode: ts.Node): readonly ts.Statement[] | null {
  if (ts.isBlock(scopeNode) || ts.isSourceFile(scopeNode)) {
    return scopeNode.statements;
  }
  if (ts.isCaseBlock(scopeNode)) {
    return scopeNode.clauses.flatMap((clause) => [...clause.statements]);
  }
  return null;
}

function scopeDirectlyDeclares(scopeNode: ts.Node, name: string): boolean {
  if (isFunctionLike(scopeNode)) {
    if (scopeNode.parameters.some((p) => bindingNameDeclares(p.name, name))) return true;
    if (ts.isFunctionExpression(scopeNode) && scopeNode.name?.text === name) return true;
    return false;
  }
  if (ts.isCatchClause(scopeNode)) {
    return scopeNode.variableDeclaration ? bindingNameDeclares(scopeNode.variableDeclaration.name, name) : false;
  }
  if (ts.isForStatement(scopeNode) || ts.isForInStatement(scopeNode) || ts.isForOfStatement(scopeNode)) {
    const init = scopeNode.initializer;
    if (init && ts.isVariableDeclarationList(init)) {
      return init.declarations.some((d) => bindingNameDeclares(d.name, name));
    }
    return false;
  }
  const stmts = getScopeStatements(scopeNode);
  if (stmts) {
    return statementListDeclares(stmts, name);
  }
  return false;
}

type AssignmentCollection = {
  exprs: ts.Expression[];
  hasOpaqueWrite: boolean;
};

function collectAssignmentsInScope(scopeNode: ts.Node, name: string, out: AssignmentCollection): void {
  const walk = (n: ts.Node) => {
    // Stop descending into any nested scope (function, block, loop, catch, switch clause)
    // that introduces its own shadowed binding for `name`.
    if (n !== scopeNode && scopeDirectlyDeclares(n, name)) {
      return;
    }

    if (ts.isBinaryExpression(n) && isAssignmentOperatorKind(n.operatorToken.kind)) {
      const lhs = unwrapParens(n.left);
      if (n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(lhs) && lhs.text === name) {
        out.exprs.push(n.right);
      } else if (assignmentTargetWrites(lhs, name)) {
        out.hasOpaqueWrite = true;
      }
    } else if (
      (ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) &&
      (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken) &&
      assignmentTargetWrites(n.operand, name)
    ) {
      out.hasOpaqueWrite = true;
    }

    ts.forEachChild(n, walk);
  };
  walk(scopeNode);
}

function lookupScopedBinding(useNode: ts.Node, name: string): { exprs: ts.Expression[]; isDynamic: boolean } {
  let cur: ts.Node | undefined = useNode.parent;
  while (cur) {
    if (
      ts.isCatchClause(cur) ||
      ts.isForStatement(cur) ||
      ts.isForInStatement(cur) ||
      ts.isForOfStatement(cur)
    ) {
      if (scopeDirectlyDeclares(cur, name)) {
        const writes: AssignmentCollection = { exprs: [], hasOpaqueWrite: false };
        collectAssignmentsInScope(cur, name, writes);
        return { exprs: writes.exprs, isDynamic: true };
      }
    }

    if (isFunctionLike(cur)) {
      if (scopeDirectlyDeclares(cur, name)) {
        const writes: AssignmentCollection = { exprs: [], hasOpaqueWrite: false };
        if (cur.body) collectAssignmentsInScope(cur.body, name, writes);
        return { exprs: writes.exprs, isDynamic: true };
      }
    }

    const scopeStatements = getScopeStatements(cur);
    if (scopeStatements) {
      if (scopeDirectlyDeclares(cur, name)) {
        let hasOpaqueDecl = false;
        let hasUninitializedDecl = false;
        const exprs: ts.Expression[] = [];

        for (const stmt of scopeStatements) {
          if (ts.isVariableStatement(stmt)) {
            for (const decl of stmt.declarationList.declarations) {
              if (!bindingNameDeclares(decl.name, name)) continue;
              if (ts.isIdentifier(decl.name)) {
                if (decl.initializer) {
                  exprs.push(decl.initializer);
                } else {
                  hasUninitializedDecl = true;
                }
              } else {
                // Destructuring binding (e.g. `const { event } = ...`) cannot be treated as a trusted literal
                hasOpaqueDecl = true;
              }
            }
          } else if (
            (ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) &&
            stmt.name?.text === name
          ) {
            hasOpaqueDecl = true;
          }
        }

        const writes: AssignmentCollection = { exprs: [], hasOpaqueWrite: false };
        collectAssignmentsInScope(cur, name, writes);
        const allExprs = [...exprs, ...writes.exprs];
        const isDynamic =
          hasOpaqueDecl || writes.hasOpaqueWrite || (hasUninitializedDecl && allExprs.length === 0);
        return { exprs: allExprs, isDynamic };
      }
    }

    cur = cur.parent;
  }

  return { exprs: [], isDynamic: true };
}

function extractStringCandidates(
  expr: ts.Expression,
  lookup: ScopedBindingLookup,
  visited = new Set<string>(),
): StringCandidate[] {
  const node = unwrapParens(expr);

  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return [{ prefix: node.text, complete: true }];
  }

  if (ts.isTemplateExpression(node)) {
    let acc: StringCandidate[] = [{ prefix: node.head.text, complete: true }];
    for (const span of node.templateSpans) {
      acc = combineCandidates(acc, extractStringCandidates(span.expression, lookup, new Set(visited)));
      if (span.literal.text.length > 0) {
        acc = combineCandidates(acc, [{ prefix: span.literal.text, complete: true }]);
      }
    }
    return acc;
  }

  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = extractStringCandidates(node.left, lookup, new Set(visited));
    const right = extractStringCandidates(node.right, lookup, new Set(visited));
    return combineCandidates(left, right);
  }

  if (ts.isArrayLiteralExpression(node)) {
    const out: StringCandidate[] = [];
    for (const el of node.elements) {
      const inner = ts.isSpreadElement(el) ? el.expression : el;
      out.push(...extractStringCandidates(inner, lookup, new Set(visited)));
    }
    return out;
  }

  if (ts.isConditionalExpression(node)) {
    return [
      ...extractStringCandidates(node.whenTrue, lookup, new Set(visited)),
      ...extractStringCandidates(node.whenFalse, lookup, new Set(visited)),
    ];
  }

  if (ts.isIdentifier(node)) {
    const name = node.text;
    if (visited.has(name)) return [{ prefix: '', complete: false }];
    const resolved = lookup(node, name);
    const nextVisited = new Set(visited);
    nextVisited.add(name);
    const out: StringCandidate[] = [];
    for (const def of resolved.exprs) {
      out.push(...extractStringCandidates(def, lookup, new Set(nextVisited)));
    }
    if (resolved.isDynamic || out.length === 0) {
      out.push({ prefix: '', complete: false });
    }
    return out;
  }

  return [{ prefix: '', complete: false }];
}

function expressionContainsOrgRoom(expr: ts.Expression, lookup: ScopedBindingLookup): boolean {
  return extractStringCandidates(expr, lookup).some((c) => c.prefix.startsWith('org:'));
}

function isReviewedEmitOrgTaskEventParam(
  sf: ts.SourceFile,
  callNode: ts.CallExpression,
  eventArg: ts.Identifier,
): boolean {
  if (eventArg.text !== 'event') return false;
  let cur: ts.Node | undefined = callNode.parent;
  while (cur) {
    if (isFunctionLike(cur)) {
      if (!ts.isFunctionDeclaration(cur) || cur.name?.text !== 'emitOrgTaskEvent') {
        return false;
      }
      const hasOrgTaskEventParam = cur.parameters.some(
        (p) => ts.isIdentifier(p.name) && p.name.text === 'event' && p.type?.getText(sf) === 'OrgTaskEvent',
      );
      if (!hasOrgTaskEventParam || !cur.body) return false;
      // Reject if `emitOrgTaskEvent`'s body declares `event` directly or mutates the parameter
      // via plain, destructuring, compound, or unary assignment.
      if (scopeDirectlyDeclares(cur.body, 'event')) return false;
      const writes: AssignmentCollection = { exprs: [], hasOpaqueWrite: false };
      collectAssignmentsInScope(cur.body, 'event', writes);
      return writes.exprs.length === 0 && !writes.hasOpaqueWrite;
    }

    // Any intervening block, loop, catch, or switch clause that shadows `event`
    // (including destructuring like `const { event } = ...`) resolves away from the parameter.
    if (scopeDirectlyDeclares(cur, 'event')) {
      return false;
    }
    cur = cur.parent;
  }
  return false;
}

/**
 * Scan TypeScript source using the TS AST for any Socket.io `.to(...)` / `.in(...)`
 * fluent chain targeting an `org:` room (including variables, arrays, `+`
 * concatenation, template literals, conditional targets, and arbitrary-length
 * fluent chains).
 */
export function scanRawOrgEmits(source: string, relFile: string): OrgEmitFinding[] {
  const sf = ts.createSourceFile(relFile, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

  const findings: OrgEmitFinding[] = [];

  const chainTargetsOrgRoom = (
    receiver: ts.Expression,
    visitedIds = new Set<string>(),
  ): boolean => {
    const cur = unwrapParens(receiver);

    if (ts.isConditionalExpression(cur)) {
      return (
        chainTargetsOrgRoom(cur.whenTrue, new Set(visitedIds)) ||
        chainTargetsOrgRoom(cur.whenFalse, new Set(visitedIds))
      );
    }

    if (
      ts.isBinaryExpression(cur) &&
      (cur.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        cur.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        cur.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
    ) {
      return (
        chainTargetsOrgRoom(cur.left, new Set(visitedIds)) ||
        chainTargetsOrgRoom(cur.right, new Set(visitedIds))
      );
    }

    if (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression)) {
      const stepName = cur.expression.name.text;
      if ((stepName === 'to' || stepName === 'in') && cur.arguments.length >= 1) {
        if (cur.arguments.some((arg) => expressionContainsOrgRoom(arg, lookupScopedBinding))) {
          return true;
        }
      }
      return chainTargetsOrgRoom(cur.expression.expression, visitedIds);
    }

    if (ts.isIdentifier(cur) && !visitedIds.has(cur.text)) {
      const nextVisited = new Set(visitedIds);
      nextVisited.add(cur.text);
      const resolved = lookupScopedBinding(cur, cur.text);
      if (resolved.exprs.some((def) => chainTargetsOrgRoom(def, new Set(nextVisited)))) {
        return true;
      }
    }

    return false;
  };

  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const methodName = node.expression.name.text;
      if (methodName === 'emit' && node.arguments.length >= 1) {
        // Walk back up the fluent chain (including split-statement and conditional targets)
        const targetsOrgRoom = chainTargetsOrgRoom(node.expression.expression);

        if (targetsOrgRoom) {
          const firstArg = unwrapParens(node.arguments[0]!);
          const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          const lineNum = line + 1;

          if (
            relFile === 'socket.ts' &&
            ts.isIdentifier(firstArg) &&
            isReviewedEmitOrgTaskEventParam(sf, node, firstArg)
          ) {
            findings.push({
              file: relFile,
              line: lineNum,
              eventKey: '__dynamic_org_task_event__',
              literalEvent: null,
            });
          } else {
            const candidates = extractStringCandidates(firstArg, lookupScopedBinding);
            const completeEvents = [...new Set(candidates.filter((c) => c.complete).map((c) => c.prefix))];
            const hasIncomplete = candidates.some((c) => !c.complete);

            for (const ev of completeEvents) {
              findings.push({ file: relFile, line: lineNum, eventKey: ev, literalEvent: ev });
            }
            if (hasIncomplete || completeEvents.length === 0) {
              findings.push({
                file: relFile,
                line: lineNum,
                eventKey: `<dynamic:${firstArg.getText(sf)}>`,
                literalEvent: null,
              });
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  return findings;
}

test('P3: AST allowlist scanner catches variable rooms, array rooms, concatenation, conditionals, logicals, and event aliases', () => {
  const fixture = `
    const room = \`org:\${orgId}\`;
    io.to(room).emit('user:status_changed', { user_id: 'u1' });

    const rooms = ['org:' + orgId];
    io.in(rooms).emit('task:agent_progress', { task_id: 't1' });

    io.in(['org:literal']).emit('unreviewed:array_event', {});

    io.to('org' + ':' + orgId).emit('unreviewed:split_concat', {});

    const prefix = 'org';
    io.to(\`\${prefix}:\${orgId}\`).emit('unreviewed:template_prefix', {});

    const condTarget = flag ? io.to('org:x') : io.to('space:y');
    condTarget.emit('unreviewed:conditional_target', {});

    (flag ? io.to('org:x') : io.to('space:y')).except('s1').emit('unreviewed:inline_conditional', {});

    const andTarget = flag && io.to('org:x');
    andTarget.emit('unreviewed:logical_and_target', {});

    const nullishTarget = maybeTarget ?? io.to('org:x');
    nullishTarget.emit('unreviewed:logical_nullish_target', {});

    (fallback || io.to('org:x')).emit('unreviewed:logical_or_target', {});

    io?.to(\`org:\${orgId}\`)
      .except('some-very-long-room-name-that-pushes-the-fluent-chain-past-one-hundred-and-sixty-characters-easily-1234567890-abcdefghijklmnopqrstuvwxyz')
      .timeout(5000)
      .emit('unreviewed:long_chain', {});

    const target = io.to(\`org:\${orgId}\`);
    target.emit('unreviewed:split_target', {});

    const evtAlias = 'user:status_changed';
    io.to('org:x').emit(evtAlias, {});

    // Safe non-org emits must not trigger findings
    io.to(\`org-members:\${orgId}\`).emit('app:changed', {});
    io.to(\`space:\${spaceId}\`).emit('message:new', {});
  `;
  const detected = scanRawOrgEmits(fixture, 'fixture.ts').map((f) => f.eventKey);
  assert.deepEqual(detected, [
    'user:status_changed',
    'task:agent_progress',
    'unreviewed:array_event',
    'unreviewed:split_concat',
    'unreviewed:template_prefix',
    'unreviewed:conditional_target',
    'unreviewed:inline_conditional',
    'unreviewed:logical_and_target',
    'unreviewed:logical_nullish_target',
    'unreviewed:logical_or_target',
    'unreviewed:long_chain',
    'unreviewed:split_target',
    'user:status_changed',
  ]);
});

test('P3: AST allowlist scanner isolates lexical scopes and prevents cross-scope assignment bleed', () => {
  const fixture = `
    const event = 'huddle:ended';
    function sibling() {
      let event;
      event = 'user:status_changed';
    }
    {
      let event = 'task:agent_progress';
      event = 'user:status_changed';
    }
    io.to('org:x').emit(event, {});
  `;
  const detected = scanRawOrgEmits(fixture, 'socket.ts').map((f) => ({
    eventKey: f.eventKey,
    literalEvent: f.literalEvent,
  }));
  assert.deepEqual(detected, [{ eventKey: 'huddle:ended', literalEvent: 'huddle:ended' }]);
});

test('P3: AST allowlist scanner restricts __dynamic_org_task_event__ strictly to unshadowed, unmutated emitOrgTaskEvent param', () => {
  const socketFixture = `
    export function emitOrgTaskEvent(orgId: string, event: OrgTaskEvent, payload: unknown): void {
      io?.to(\`org:\${orgId}\`).emit(event, payload);
    }

    export function rogueEmitter(orgId: string, payload: unknown): void {
      const event = 'unreviewed:secret';
      io.to(\`org:\${orgId}\`).emit(event, payload);
    }

    export function allowedSibling(orgId: string, payload: unknown): void {
      const event = 'huddle:ended';
      io.to(\`org:\${orgId}\`).emit(event, payload);
    }

    export function rogueParamEmitter(orgId: string, event: string, payload: unknown): void {
      io.to(\`org:\${orgId}\`).emit(event, payload);
    }
  `;
  assert.deepEqual(
    scanRawOrgEmits(socketFixture, 'socket.ts').map((f) => ({
      eventKey: f.eventKey,
      literalEvent: f.literalEvent,
    })),
    [
      { eventKey: '__dynamic_org_task_event__', literalEvent: null },
      { eventKey: 'unreviewed:secret', literalEvent: 'unreviewed:secret' },
      { eventKey: 'huddle:ended', literalEvent: 'huddle:ended' },
      { eventKey: '<dynamic:event>', literalEvent: null },
    ],
  );

  // Destructuring shadow inside emitOrgTaskEvent must NOT get __dynamic_org_task_event__
  const destructureShadow = `
    export function emitOrgTaskEvent(orgId: string, event: OrgTaskEvent, payload: unknown): void {
      {
        const { event } = { event: 'user:status_changed' };
        io.to('org:x').emit(event, payload);
      }
    }
  `;
  assert.deepEqual(
    scanRawOrgEmits(destructureShadow, 'socket.ts').map((f) => f.eventKey),
    ['<dynamic:event>'],
  );

  // Destructuring assignment to event param inside emitOrgTaskEvent must NOT get __dynamic_org_task_event__
  const destructureAssign = `
    export function emitOrgTaskEvent(orgId: string, event: OrgTaskEvent, payload: unknown): void {
      ({ event } = { event: 'user:status_changed' } as any);
      io.to('org:x').emit(event, payload);
    }
  `;
  assert.deepEqual(
    scanRawOrgEmits(destructureAssign, 'socket.ts').map((f) => f.eventKey),
    ['<dynamic:event>'],
  );

  // Compound assignments (`||=`, `+=`) to event param inside emitOrgTaskEvent must NOT get __dynamic_org_task_event__
  const compoundOrAssign = `
    export function emitOrgTaskEvent(orgId: string, event: OrgTaskEvent, payload: unknown): void {
      event ||= 'user:status_changed' as any;
      io.to('org:x').emit(event, payload);
    }
  `;
  assert.deepEqual(
    scanRawOrgEmits(compoundOrAssign, 'socket.ts').map((f) => f.eventKey),
    ['<dynamic:event>'],
  );

  const compoundPlusAssign = `
    export function emitOrgTaskEvent(orgId: string, event: OrgTaskEvent, payload: unknown): void {
      event += '' as any;
      io.to('org:x').emit(event, payload);
    }
  `;
  assert.deepEqual(
    scanRawOrgEmits(compoundPlusAssign, 'socket.ts').map((f) => f.eventKey),
    ['<dynamic:event>'],
  );

  // Unary write (`++` / `--`) to event param inside emitOrgTaskEvent must NOT get __dynamic_org_task_event__
  const unaryPrefixWrite = `
    export function emitOrgTaskEvent(orgId: string, event: OrgTaskEvent, payload: unknown): void {
      ++(event as any);
      io.to('org:x').emit(event, payload);
    }
  `;
  assert.deepEqual(
    scanRawOrgEmits(unaryPrefixWrite, 'socket.ts').map((f) => f.eventKey),
    ['<dynamic:event>'],
  );

  const unaryPostfixWrite = `
    export function emitOrgTaskEvent(orgId: string, event: OrgTaskEvent, payload: unknown): void {
      (event as any)--;
      io.to('org:x').emit(event, payload);
    }
  `;
  assert.deepEqual(
    scanRawOrgEmits(unaryPostfixWrite, 'socket.ts').map((f) => f.eventKey),
    ['<dynamic:event>'],
  );

  // Switch fall-through shadowing inside emitOrgTaskEvent shares CaseBlock scope and must NOT get __dynamic_org_task_event__
  const switchFallthroughShadow = `
    export function emitOrgTaskEvent(orgId: string, event: OrgTaskEvent, payload: unknown): void {
      switch (orgId) {
        case '1':
          let event = 'user:status_changed';
        default:
          io.to('org:x').emit(event, payload);
      }
    }
  `;
  assert.deepEqual(
    scanRawOrgEmits(switchFallthroughShadow, 'socket.ts').map((f) => ({
      eventKey: f.eventKey,
      literalEvent: f.literalEvent,
    })),
    [{ eventKey: 'user:status_changed', literalEvent: 'user:status_changed' }],
  );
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
