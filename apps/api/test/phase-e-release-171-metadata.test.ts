import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..', '..');

const activeVersion: string = JSON.parse(readRepoFile('package.json')).version;
const EXPECTED_RELEASE = '0.3.0-preview.171';
const EXPECTED_SCHEMA_HEAD = '0.3.0-preview.170.1';
const EXPECTED_DATE = '2026-12-18';

const ROLLBACK_FLAGS = [
  'DEFT_MCP_COMPACT_PROFILES',
  'DEFT_AGENT_THREAD_FOLLOW',
  'DEFT_EXTERNAL_DECISION_CARDS',
] as const;

const PERSONAL_MCP_CLIENT_ROUTES = [
  'ChatGPT web',
  'ChatGPT desktop',
  'Claude Desktop',
  'Cursor / Grok Build',
  'Grok Build',
  'T3 Code',
] as const;

const RESTRICTED_PUBLIC_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  { label: 'v2-14dec', regex: /v2-14dec/i },
  { label: 'docs/superpowers', regex: /docs\/superpowers/i },
  { label: 'docs/audits', regex: /docs\/audits/i },
  { label: 'audit', regex: /audit/i },
  { label: 'gemini', regex: /gemini/i },
  { label: 'Neon', regex: /\bneon\b/i },
  { label: 'Codex', regex: /\bcodex\b/i },
  { label: 'Astra', regex: /\bastra\b/i },
  { label: 'WP0-WP6', regex: /\bWP[0-6]\b/i },
];

function readRepoFile(...segments: string[]): string {
  return readFileSync(resolve(repoRoot, ...segments), 'utf8');
}

function extractRelease171ChangelogSection(changelog: string): string {
  const startMarker = `## [${EXPECTED_RELEASE}]`;
  const startIdx = changelog.indexOf(startMarker);
  assert.ok(startIdx >= 0, `CHANGELOG.md is missing section "${startMarker}"`);
  const rest = changelog.slice(startIdx);
  const nextHeadingOffset = rest.slice(startMarker.length).search(/\r?\n## \[/);
  return nextHeadingOffset >= 0
    ? rest.slice(0, startMarker.length + nextHeadingOffset)
    : rest;
}

describe('Release v0.3.0-preview.171 metadata, changelog, and compatibility matrix', () => {
  test('version metadata across package.json, agent-channel.ts, and Hermes manifest stays aligned and keeps schema head at 0.3.0-preview.170.1', () => {
    assert.match(activeVersion, /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/);

    const agentChannelSource = readRepoFile('apps', 'api', 'src', 'lib', 'agent-channel.ts');
    assert.match(
      agentChannelSource,
      new RegExp(
        `export const DEFT_RELEASE_VERSION\\s*=\\s*process\\.env\\.DEFT_RELEASE_VERSION\\s*\\|\\|\\s*'${activeVersion.replace(/\./g, '\\.')}';`,
      ),
      'DEFT_RELEASE_VERSION fallback must match package.json',
    );
    assert.match(
      agentChannelSource,
      new RegExp(
        `export const DEFT_SCHEMA_HEAD\\s*=\\s*'${EXPECTED_SCHEMA_HEAD.replace(/\./g, '\\.')}';`,
      ),
      'DEFT_SCHEMA_HEAD must remain 0.3.0-preview.170.1 (no new migrations)',
    );

    const hermesManifest = JSON.parse(
      readRepoFile('integrations', 'hermes', 'integration-manifest.json'),
    ) as {
      deft_release: string;
      deft_release_compatibility: string;
    };
    assert.equal(hermesManifest.deft_release, activeVersion);
    assert.equal(hermesManifest.deft_release_compatibility, `=${activeVersion}`);
  });

  test('CHANGELOG.md places 0.3.0-preview.171 directly under Unreleased with upgrade guidance, rollback switches, and matrix link', { skip: activeVersion !== EXPECTED_RELEASE }, () => {
    const changelog = readRepoFile('CHANGELOG.md');
    assert.match(
      changelog,
      new RegExp(
        `## \\[Unreleased\\]\\r?\\n\\r?\\n## \\[${EXPECTED_RELEASE.replace(/\./g, '\\.')}\\] — ${EXPECTED_DATE} \\(prerelease\\)`,
      ),
      '0.3.0-preview.171 heading must appear directly beneath ## [Unreleased]',
    );

    const section171 = extractRelease171ChangelogSection(changelog);
    assert.match(section171, /### Before you upgrade/);
    assert.match(section171, /### Agents & MCP/);
    assert.ok(section171.includes(EXPECTED_SCHEMA_HEAD), 'Changelog must state schema head remains 0.3.0-preview.170.1');
    assert.ok(
      section171.includes('docs/mcp-client-compatibility-matrix.md'),
      'Changelog must link to docs/mcp-client-compatibility-matrix.md',
    );
    assert.ok(section171.includes('approve:actions'), 'Changelog must document approve:actions scope');
    assert.ok(section171.includes('?profile=core|work|full'), 'Changelog must document toolset profiles');
    assert.ok(section171.includes('405 Method Not Allowed'), 'Changelog must document 405 Method Not Allowed');

    for (const flag of ROLLBACK_FLAGS) {
      assert.ok(section171.includes(flag), `Changelog 0.3.0-preview.171 section missing rollback switch ${flag}`);
    }
    assert.doesNotMatch(section171, /DEFT_HANDLE_ROUTE_ALIASES/, 'Changelog must not advertise retired DEFT_HANDLE_ROUTE_ALIASES');
    assert.doesNotMatch(section171, /handle_routes/, 'Changelog must not advertise retired handle_routes');
  });

  test('docs/mcp-client-compatibility-matrix.md stamps release/date, lists all 6 client routes with live HTTPS qualification status, and documents bridge + rollback flags', () => {
    const matrix = readRepoFile('docs', 'mcp-client-compatibility-matrix.md');

    assert.ok(matrix.includes(`v${EXPECTED_RELEASE}`), 'Matrix must be release-stamped v0.3.0-preview.171');
    assert.ok(matrix.includes(EXPECTED_DATE), 'Matrix must be dated 2026-12-18');
    assert.ok(matrix.includes('/api/mcp/v1'), 'Matrix must cover /api/mcp/v1');
    assert.ok(matrix.includes('deft.agent_channel.v2'), 'Matrix must cover deft.agent_channel.v2');
    assert.ok(matrix.includes('@deft/agent-bridge'), 'Matrix must cover @deft/agent-bridge');

    // Every one of the 6 personal MCP client routes must appear in its own table row
    // with automated verification separated from pending live HTTPS verification.
    const tableRows = matrix
      .split(/\r?\n/)
      .filter((line) => /^\|\s*[1-6]\s*\|/.test(line));
    assert.equal(tableRows.length, 6, 'Matrix must contain exactly 6 numbered personal MCP client rows');

    for (const route of PERSONAL_MCP_CLIENT_ROUTES) {
      assert.ok(matrix.includes(route), `Matrix missing personal MCP client route: ${route}`);
    }
    assert.ok(matrix.includes('Agents Window'), 'Matrix must mention Cursor / Grok Build (Agents Window)');
    assert.ok(matrix.includes('Terminal UI'), 'Matrix must mention Grok Build (Terminal UI)');
    assert.ok(matrix.includes('gateway on and off'), 'Matrix must mention T3 Code gateway on and off');

    for (const row of tableRows) {
      assert.ok(
        row.includes('Verified (automated)'),
        `Client row must mark automated server contract as Verified (automated): ${row}`,
      );
      const live = row.split(/(?<!\\)\|/)[5]?.replaceAll('\x60', '').trim() ?? '';
      if (live !== 'Pending live HTTPS test') {
        assert.match(live, /^Verified \(live HTTPS\)/, row);
        assert.match(live, /\[[^\]]+\]\([^)]+\)|https:\/\/\S+|\b\d{4}-\d{2}-\d{2}\b.+\S/, 'Live verification requires linked or dated evidence');
      }
    }

    // Required disclosures & checklist items
    assert.match(matrix, /never creates an inbound `@mention` listener/i);
    assert.match(matrix, /never substitutes for live external HTTPS client qualification/i);
    assert.match(matrix, /405 Method Not Allowed/);
    assert.match(matrix, /RFC 9728/);
    assert.match(matrix, /WWW-Authenticate/);
    assert.match(matrix, /Mcp-Session-Id/);
    assert.match(matrix, /approve:actions/);
    assert.match(matrix, /read:workspace/);
    assert.match(matrix, /write:workspace/);

    for (const flag of ROLLBACK_FLAGS) {
      assert.ok(matrix.includes(flag), `Matrix missing rollback flag ${flag}`);
    }
  });

  // Intentionally scoped to the new v0.3.0-preview.171 release artifacts
  // (the 0.3.0-preview.171 CHANGELOG entry and docs/mcp-client-compatibility-matrix.md),
  // leaving historical pre-171 changelog entries unmodified.
  test('new v0.3.0-preview.171 release entry and compatibility matrix contain no internal planning paths or restricted keywords', () => {
    const changelogSection171 = activeVersion === EXPECTED_RELEASE
      ? extractRelease171ChangelogSection(readRepoFile('CHANGELOG.md')) : '';
    const matrix = readRepoFile('docs', 'mcp-client-compatibility-matrix.md');

    for (const [docName, content] of [
      ['CHANGELOG.md (0.3.0-preview.171)', changelogSection171],
      ['docs/mcp-client-compatibility-matrix.md', matrix],
    ] as const) {
      for (const { label, regex } of RESTRICTED_PUBLIC_PATTERNS) {
        assert.doesNotMatch(
          content,
          regex,
          `${docName} must not contain restricted internal term "${label}"`,
        );
      }
    }
  });
});
