import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { upgradeManifest } from '../../../packages/db/upgrades/manifest.js';

test('public source release and schema metadata match product and supported upgrade identities', () => {
  const root = resolve(import.meta.dirname, '../../..');
  const product = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as { version: string };
  const source = readFileSync(resolve(root, 'apps/api/src/lib/agent-channel.ts'), 'utf8');
  const fallback = /DEFT_RELEASE_VERSION = process\.env\.DEFT_RELEASE_VERSION \|\| '([^']+)'/.exec(source)?.[1];
  const schemaHead = /DEFT_SCHEMA_HEAD = '([^']+)'/.exec(source)?.[1];
  assert.equal(fallback, product.version, 'Source-built health and agent handshake must identify this product candidate');
  assert.equal(schemaHead, upgradeManifest.migrations.at(-1)?.version, 'Public schema head must identify the supported current upgrade manifest');
});

test('the Dockerfile carries no release version of its own', () => {
  const root = resolve(import.meta.dirname, '../../..');
  const dockerfile = readFileSync(resolve(root, 'Dockerfile'), 'utf8');
  const defaults = [...dockerfile.matchAll(/^ARG DEFT_RELEASE_VERSION=(.*)$/gm)].map((match) => match[1].trim());
  assert.ok(defaults.length > 0, 'the Dockerfile declares DEFT_RELEASE_VERSION');
  for (const value of defaults) {
    assert.equal(value, '', 'a plain local build must fall back to the source version, not a Dockerfile default');
  }
});
