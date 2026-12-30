import '../lib/emoji-data.test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import nextConfig from '../../next.config';
import {
  CLDR_LICENSE_NOTICE,
  CLDR_VERSION,
  buildEmojiSearchIndex,
  generateEmojiIndexFiles,
  type CldrIdentity,
} from '../../scripts/generate-emoji-index';
import {
  EMOJI_DATA,
  EMOJI_INDEX_URL,
  LEGACY_REACTION_ALIASES,
  isValidEmojiSearchIndex,
  normalizeEmojiQuery,
  type EmojiSearchIndex,
} from '../lib/emoji-data';

const webRoot = fileURLToPath(new URL('../..', import.meta.url));
const indexPath = path.join(webRoot, 'public', 'emoji', 'cldr-en-v1.json');
const generatorPath = path.join(webRoot, 'scripts', 'generate-emoji-index.ts');

const distinctGridEmoji = [...new Set(Object.values(EMOJI_DATA).flatMap((category) => category.emoji))];

test('cldr-en-v1.json maps every distinct emoji in EMOJI_DATA with pinned metadata, full license notice, and intact variation selectors', () => {
  const raw = readFileSync(indexPath, 'utf8');
  assert.equal(raw.includes('\uFFFD'), false, 'no replacement character');
  assert.equal(raw.includes('C:\\'), false, 'no local Windows path leaks');
  assert.equal(raw.includes('/tmp/'), false, 'no temp path leaks');

  const index = JSON.parse(raw) as EmojiSearchIndex;
  assert.equal(isValidEmojiSearchIndex(index), true, 'matches runtime schema validator');
  assert.equal(index.schemaVersion, 1);
  assert.equal(index.locale, 'en');
  assert.equal(index.source.version, CLDR_VERSION);
  assert.match(index.source.attribution, /Unicode/i);
  assert.match(index.source.attribution, /CLDR/i);
  assert.match(index.source.license, /Unicode/i);
  assert.match(index.source.license, /Unicode-3\.0/);
  assert.equal(index.source.licenseNotice, CLDR_LICENSE_NOTICE);
  assert.ok(index.source.licenseNotice.includes('Copyright © 2004-2025 Unicode, Inc.'));
  assert.ok(index.source.licenseNotice.includes('Permission is hereby granted'));
  assert.ok(index.source.licenseNotice.includes('SPDX-License-Identifier: Unicode-3.0'));

  assert.equal(index.entries.length, distinctGridEmoji.length, 'exact 1-to-1 entry count for all distinct grid emojis');
  const byEmoji = new Map(index.entries.map((entry) => [entry.emoji, entry]));
  assert.equal(byEmoji.size, distinctGridEmoji.length, 'no duplicate entries in generated index');

  for (const emoji of distinctGridEmoji) {
    const entry = byEmoji.get(emoji);
    assert.ok(entry, `missing CLDR index entry for ${emoji}`);
    assert.ok(entry.name.length > 0, `${emoji} has normalized name`);
    assert.ok(entry.keywords.length > 0, `${emoji} has normalized keywords`);
    if (emoji.includes('\uFE0F')) {
      assert.equal(entry.emoji.includes('\uFE0F'), true, `variation selector preserved for ${emoji}`);
    }
  }

  // Verify explicit shortcode aliases and all shared legacy display aliases.
  assert.ok(byEmoji.get('👍')!.aliases.includes('+1'));
  assert.ok(byEmoji.get('👍')!.aliases.includes('thumbsup'));
  assert.ok(byEmoji.get('👎')!.aliases.includes('-1'));
  assert.ok(byEmoji.get('👎')!.aliases.includes('thumbsdown'));
  assert.ok(byEmoji.get('🎉')!.aliases.includes('tada'));
  assert.ok(byEmoji.get('🚀')!.aliases.includes('rocket'));
  assert.equal(byEmoji.get('🦊')!.name, 'fox');
  for (const [alias, emoji] of Object.entries(LEGACY_REACTION_ALIASES)) {
    assert.ok(
      byEmoji.get(emoji)!.aliases.includes(normalizeEmojiQuery(alias)),
      `legacy alias ${alias} is indexed on ${emoji}`,
    );
  }
});

test('generator produces byte-identical JSON from local fixture inputs with zero network calls', () => {
  const generatorSource = readFileSync(generatorPath, 'utf8');
  assert.equal(/\bfetch\s*\(|node:https?|http\.get|https\.get/.test(generatorSource), false, 'generator never makes network calls');

  const workDir = mkdtempSync(path.join(tmpdir(), 'deft-emoji-index-'));
  try {
    const baseAnnotations: Record<string, { tts: string[]; default: string[] }> = {};
    const derivedAnnotations: Record<string, { tts: string[]; default: string[] }> = {};
    const splitAt = distinctGridEmoji.length - 10;

    distinctGridEmoji.forEach((emoji, idx) => {
      // Strip U+FE0F on annotation keys to exercise variation-selector fallback lookup.
      const cldrKey = emoji.replace(/\uFE0F/g, '');
      const record = {
        tts: [emoji === '🦖' ? 'T-Rex' : emoji === '🦊' ? 'fox' : `fixture-emoji-${idx}`],
        default: emoji === '👍'
          ? ['+1', 'thumb', 'up']
          : emoji === '👎'
            ? ['-1', 'thumb', 'down']
            : [`kw-${idx}`, 'common'],
      };
      if (idx < splitAt) {
        baseAnnotations[cldrKey] = record;
      } else {
        derivedAnnotations[cldrKey] = record;
      }
    });

    const annPath = path.join(workDir, 'annotations.json');
    const derPath = path.join(workDir, 'annotations-derived.json');
    writeFileSync(annPath, JSON.stringify({ annotations: { identity: { language: 'en' }, annotations: baseAnnotations } }));
    writeFileSync(derPath, JSON.stringify({ annotationsDerived: { identity: { language: 'en' }, annotations: derivedAnnotations } }));

    const out1 = path.join(workDir, 'out-1.json');
    const out2 = path.join(workDir, 'out-2.json');
    const outCli = path.join(workDir, 'out-cli.json');

    const run1 = generateEmojiIndexFiles({ annotationsPath: annPath, derivedPath: derPath, outPath: out1 });
    const run2 = generateEmojiIndexFiles({ annotationsPath: annPath, derivedPath: derPath, outPath: out2 });
    assert.equal(Buffer.compare(readFileSync(out1), readFileSync(out2)), 0, 'repeated runs are byte-identical');
    assert.equal(run1.index.entries.length, distinctGridEmoji.length);
    assert.equal(run1.index.source.licenseNotice, CLDR_LICENSE_NOTICE);
    assert.equal(run2.index.entries.find((entry) => entry.emoji === '🦖')?.name, 't rex');
    assert.equal(run2.index.entries.find((entry) => entry.emoji === '❤️')?.emoji, '❤️');

    const cli = spawnSync(
      process.execPath,
      ['--import', 'tsx', generatorPath, '--annotations', annPath, '--derived', derPath, '--out', outCli],
      { cwd: webRoot, encoding: 'utf8' },
    );
    assert.equal(cli.status, 0, cli.stderr);
    assert.equal(Buffer.compare(readFileSync(outCli), readFileSync(out1)), 0, 'CLI output matches programmatic output byte-for-byte');

    assert.throws(
      () =>
        buildEmojiSearchIndex({
          annotations: { annotations: { identity: { language: 'en' }, annotations: {} } },
          derived: { annotationsDerived: { identity: { language: 'en' }, annotations: {} } },
          emojis: ['🦊'],
          legacyAliases: {},
        }),
      /Missing CLDR English annotations/,
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('generator enforces English-only CLDR identity, version pinning, and immutable cldr-en-v1.json protection', () => {
  const foxRecords = { '🦊': { tts: ['fox'], default: ['animal', 'fox'] } };
  const makePair = (annIdentity?: CldrIdentity, derIdentity: CldrIdentity = { language: 'en' }) => ({
    annotations: { annotations: { identity: annIdentity, annotations: foxRecords } },
    derived: { annotationsDerived: { identity: derIdentity, annotations: {} } },
    emojis: ['🦊'],
    legacyAliases: {},
  });

  // Matching CLDR version forms succeed.
  assert.equal(buildEmojiSearchIndex(makePair({ language: 'en' })).entries[0]?.name, 'fox');
  assert.equal(
    buildEmojiSearchIndex(makePair({ language: 'en', version: { _cldrVersion: '47' } })).entries[0]?.name,
    'fox',
  );
  assert.equal(
    buildEmojiSearchIndex(makePair({ language: 'en', version: { _cldrVersion: '47.0.0' } })).entries[0]?.name,
    'fox',
  );

  // Non-English, missing language, and regional/script/variant locales are rejected.
  assert.throws(() => buildEmojiSearchIndex(makePair({ language: 'fr' })), /identity\.language="en"/);
  assert.throws(() => buildEmojiSearchIndex(makePair({})), /identity\.language="en"/);
  assert.throws(() => buildEmojiSearchIndex(makePair(undefined)), /missing identity metadata/);
  assert.throws(
    () => buildEmojiSearchIndex(makePair({ language: 'en', territory: 'GB' })),
    /identity\.territory/,
  );
  assert.throws(
    () => buildEmojiSearchIndex(makePair({ language: 'en', script: 'Latn' })),
    /identity\.script/,
  );
  assert.throws(
    () => buildEmojiSearchIndex(makePair({ language: 'en', variant: 'POSIX' })),
    /identity\.variant/,
  );
  assert.throws(
    () => buildEmojiSearchIndex(makePair({ language: 'en' }, { language: 'fr' })),
    /annotationsDerived.*identity\.language="en"/,
  );

  // Mismatched _cldrVersion and invalid semver formats are rejected.
  assert.throws(
    () => buildEmojiSearchIndex(makePair({ language: 'en', version: { _cldrVersion: '46' } })),
    /_cldrVersion/,
  );
  assert.throws(
    () => buildEmojiSearchIndex(makePair({ language: 'en' }, { language: 'en', version: { _cldrVersion: '46' } })),
    /_cldrVersion/,
  );
  assert.throws(() => buildEmojiSearchIndex({ ...makePair({ language: 'en' }), version: '47' }), /semver/);
  assert.throws(() => buildEmojiSearchIndex({ ...makePair({ language: 'en' }), version: '047.0.0' }), /semver/);
  assert.throws(() => buildEmojiSearchIndex({ ...makePair({ language: 'en' }), version: 'latest' }), /semver/);

  // Targeting cldr-en-v1.json with a version other than 47.0.0 is refused without mutating disk.
  const workDir = mkdtempSync(path.join(tmpdir(), 'deft-emoji-pin-'));
  try {
    const annPath = path.join(workDir, 'annotations.json');
    const derPath = path.join(workDir, 'annotations-derived.json');
    writeFileSync(annPath, JSON.stringify({ annotations: { identity: { language: 'en' }, annotations: foxRecords } }));
    writeFileSync(derPath, JSON.stringify({ annotationsDerived: { identity: { language: 'en' }, annotations: {} } }));

    const pinnedV1Out = path.join(workDir, 'cldr-en-v1.json');
    assert.throws(
      () =>
        generateEmojiIndexFiles({
          annotationsPath: annPath,
          derivedPath: derPath,
          outPath: pinnedV1Out,
          emojis: ['🦊'],
          legacyAliases: {},
          version: '48.0.0',
        }),
      /pinned to CLDR 47\.0\.0/,
    );
    assert.equal(existsSync(pinnedV1Out), false, 'refused write does not create cldr-en-v1.json');

    const upperPinnedV1Out = path.join(workDir, 'CLDR-EN-V1.JSON');
    assert.throws(
      () =>
        generateEmojiIndexFiles({
          annotationsPath: annPath,
          derivedPath: derPath,
          outPath: upperPinnedV1Out,
          emojis: ['🦊'],
          legacyAliases: {},
          version: '48.0.0',
        }),
      /pinned to CLDR 47\.0\.0/,
    );
    assert.equal(existsSync(upperPinnedV1Out), false, 'case-insensitive pinned v1 target is also refused');

    const cli = spawnSync(
      process.execPath,
      ['--import', 'tsx', generatorPath, '--annotations', annPath, '--derived', derPath, '--out', pinnedV1Out, '--version', '48.0.0'],
      { cwd: webRoot, encoding: 'utf8' },
    );
    assert.notEqual(cli.status, 0, 'CLI refuses incompatible --version targeting cldr-en-v1.json');
    assert.match(cli.stderr, /pinned to CLDR 47\.0\.0/);
    assert.equal(existsSync(pinnedV1Out), false);

    // A new versioned filename succeeds for a newer CLDR version.
    const nextVersionOut = path.join(workDir, 'cldr-en-v2.json');
    const upgraded = generateEmojiIndexFiles({
      annotationsPath: annPath,
      derivedPath: derPath,
      outPath: nextVersionOut,
      emojis: ['🦊'],
      legacyAliases: {},
      version: '48.0.0',
    });
    assert.equal(upgraded.index.source.version, '48.0.0');
    assert.equal(existsSync(nextVersionOut), true);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('next.config.ts scopes public immutable Cache-Control strictly to /emoji/cldr-en-v1.json and never /api/files/emoji/*', async () => {
  const rules = await nextConfig.headers!();

  const cacheControlFor = (pathname: string): string | undefined => {
    let value: string | undefined;
    for (const rule of rules) {
      const prefix = rule.source.endsWith('/:path*') ? rule.source.slice(0, -'/:path*'.length) + '/' : null;
      const matches = rule.source === '/(.*)' || rule.source === pathname || (prefix !== null && pathname.startsWith(prefix));
      if (!matches) continue;
      for (const header of rule.headers) {
        if (header.key.toLowerCase() === 'cache-control') value = header.value;
      }
    }
    return value;
  };

  assert.equal(cacheControlFor(EMOJI_INDEX_URL), 'public, max-age=31536000, immutable');
  assert.equal(cacheControlFor('/api/files/emoji/11111111-1111-4111-8111-111111111111.png'), undefined);
  assert.equal(cacheControlFor('/api/files/emoji/party-fox.webp'), undefined);
  assert.equal(cacheControlFor('/api/emoji'), undefined);
  assert.equal(cacheControlFor('/emoji/other.json'), undefined);

  for (const rule of rules) {
    for (const header of rule.headers) {
      if (header.key.toLowerCase() === 'cache-control' && /public|immutable/i.test(header.value)) {
        assert.equal(rule.source, EMOJI_INDEX_URL, `public/immutable Cache-Control must only apply to ${EMOJI_INDEX_URL}`);
      }
    }
  }
});

test('space-chat.tsx and thread-panel.tsx consume shared displayEmoji without duplicate alias tables', () => {
  for (const rel of ['src/components/space-chat.tsx', 'src/components/thread-panel.tsx']) {
    const source = readFileSync(path.join(webRoot, rel), 'utf8');
    assert.match(source, /import\s*\{[^}]*\bdisplayEmoji\b[^}]*\}\s*from\s*['"]@\/lib\/emoji-data['"]/, `${rel} imports displayEmoji`);
    assert.equal(source.includes('SHORTCODE_TO_EMOJI'), false, `${rel} has no duplicate SHORTCODE_TO_EMOJI map`);
  }
});
