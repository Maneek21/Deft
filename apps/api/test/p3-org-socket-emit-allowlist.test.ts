import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import test from 'node:test';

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

test('P3: every raw org:<id> socket emit in apps/api/src is on the reviewed allowlist', () => {
  const srcRoot = resolve(process.cwd(), 'src');
  const files = walkTsFiles(srcRoot);
  assert.ok(files.length > 20, `expected API source files under ${srcRoot}`);

  // Matches `.to(`org:...`).emit('event'` or `.in(`org:...`).emit('event'` (including multiline chains)
  const directOrgEmitRe = /\.(?:to|in)\(\s*[`'"]org:[^`'"]*[`'"]\s*\)[\s\S]{0,160}?\.emit\(\s*(?:[`'"]([^`'"]+)[`'"]|([A-Za-z_$][\w$]*))/g;

  const violations: string[] = [];

  for (const file of files) {
    const rel = relative(srcRoot, file).replace(/\\/g, '/');
    const source = readFileSync(file, 'utf8');
    let match: RegExpExecArray | null;
    while ((match = directOrgEmitRe.exec(source)) !== null) {
      const literalEvent = match[1];
      const dynamicVar = match[2];
      const eventKey = literalEvent ?? (rel === 'socket.ts' && dynamicVar === 'event' ? '__dynamic_org_task_event__' : `<dynamic:${dynamicVar}>`);
      const line = source.slice(0, match.index).split('\n').length;

      if (literalEvent && FORBIDDEN_RAW_ORG_EVENTS.has(literalEvent)) {
        violations.push(`${rel}:${line} emits forbidden raw org: event "${literalEvent}" — use audience-routed emitter instead`);
        continue;
      }

      const allowed = REVIEWED_ORG_EMITS[rel];
      if (!allowed || !allowed.has(eventKey)) {
        violations.push(`${rel}:${line} emits unreviewed raw org: event "${eventKey}"`);
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Unreviewed raw org: socket emits found:\n${violations.map((v) => `  - ${v}`).join('\n')}`,
  );
});
