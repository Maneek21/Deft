import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EMOJI_DATA,
  LEGACY_REACTION_ALIASES,
  normalizeEmojiQuery,
  type EmojiIndexEntry,
  type EmojiSearchIndex,
} from '../src/lib/emoji-data';

export const CLDR_VERSION = '47.0.0';
export const CLDR_SOURCE_NAME = 'Unicode CLDR JSON (cldr-annotations-full, cldr-annotations-derived-full)';
export const CLDR_ATTRIBUTION = 'Unicode CLDR English Emoji Annotations — Copyright © Unicode, Inc. (https://cldr.unicode.org/)';
export const CLDR_LICENSE = 'Unicode License v3 (Unicode-3.0) — https://www.unicode.org/license.txt';
export const CLDR_LICENSE_NOTICE = [
  'UNICODE LICENSE V3',
  '',
  'COPYRIGHT AND PERMISSION NOTICE',
  '',
  'Copyright © 2004-2025 Unicode, Inc.',
  '',
  'NOTICE TO USER: Carefully read the following legal agreement. BY',
  'DOWNLOADING, INSTALLING, COPYING OR OTHERWISE USING DATA FILES, AND/OR',
  'SOFTWARE, YOU UNEQUIVOCALLY ACCEPT, AND AGREE TO BE BOUND BY, ALL OF THE',
  'TERMS AND CONDITIONS OF THIS AGREEMENT. IF YOU DO NOT AGREE, DO NOT',
  'DOWNLOAD, INSTALL, COPY, DISTRIBUTE OR USE THE DATA FILES OR SOFTWARE.',
  '',
  'Permission is hereby granted, free of charge, to any person obtaining a',
  'copy of data files and any associated documentation (the "Data Files") or',
  'software and any associated documentation (the "Software") to deal in the',
  'Data Files or Software without restriction, including without limitation',
  'the rights to use, copy, modify, merge, publish, distribute, and/or sell',
  'copies of the Data Files or Software, and to permit persons to whom the',
  'Data Files or Software are furnished to do so, provided that either (a)',
  'this copyright and permission notice appear with all copies of the Data',
  'Files or Software, or (b) this copyright and permission notice appear in',
  'associated Documentation.',
  '',
  'THE DATA FILES AND SOFTWARE ARE PROVIDED "AS IS", WITHOUT WARRANTY OF ANY',
  'KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF',
  'MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT OF',
  'THIRD PARTY RIGHTS.',
  '',
  'IN NO EVENT SHALL THE COPYRIGHT HOLDER OR HOLDERS INCLUDED IN THIS NOTICE',
  'BE LIABLE FOR ANY CLAIM, OR ANY SPECIAL INDIRECT OR CONSEQUENTIAL DAMAGES,',
  'OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS,',
  'WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION,',
  'ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THE DATA',
  'FILES OR SOFTWARE.',
  '',
  'Except as contained in this notice, the name of a copyright holder shall',
  'not be used in advertising or otherwise to promote the sale, use or other',
  'dealings in these Data Files or Software without prior written',
  'authorization of the copyright holder.',
  '',
  'SPDX-License-Identifier: Unicode-3.0',
].join('\n');

export type CldrIdentity = {
  language?: string;
  territory?: string;
  script?: string;
  variant?: string;
  version?: {
    _cldrVersion?: string;
    _unicodeVersion?: string;
  };
};

export type CldrAnnotationRecord = {
  default?: string[];
  tts?: string[];
};

export type CldrAnnotationsFile = {
  annotations?: {
    identity?: CldrIdentity;
    annotations?: Record<string, CldrAnnotationRecord>;
  };
};

export type CldrAnnotationsDerivedFile = {
  annotationsDerived?: {
    identity?: CldrIdentity;
    annotations?: Record<string, CldrAnnotationRecord>;
  };
};

/**
 * Explicit shortcode aliases beyond CLDR names and keywords.
 * All legacy display aliases from LEGACY_REACTION_ALIASES are merged automatically;
 * this table adds common Slack/GitHub shortcodes for emojis in EMOJI_DATA.
 */
export const EXPLICIT_SHORTCODE_ALIASES: Readonly<Record<string, readonly string[]>> = {
  '👍': ['+1', 'thumbsup', 'thumbs_up'],
  '👎': ['-1', 'thumbsdown', 'thumbs_down'],
  '❤️': ['heart', 'red_heart'],
  '🎉': ['tada', 'party_popper'],
  '🎊': ['confetti_ball'],
  '🚀': ['rocket'],
  '🔥': ['fire'],
  '✨': ['sparkles'],
  '😂': ['joy', 'laughing'],
  '🤣': ['rofl'],
  '😄': ['smile'],
  '😊': ['blush'],
  '😉': ['wink'],
  '😍': ['heart_eyes'],
  '🤔': ['thinking'],
  '🫡': ['saluting_face', 'salute'],
  '🤯': ['exploding_head'],
  '🥳': ['partying_face'],
  '😮': ['open_mouth'],
  '😢': ['cry'],
  '😭': ['sob'],
  '😡': ['angry', 'rage'],
  '💀': ['skull'],
  '💩': ['poop', 'hankey'],
  '👻': ['ghost'],
  '🤖': ['robot'],
  '👋': ['wave'],
  '👌': ['ok_hand'],
  '✌️': ['v', 'peace'],
  '🤞': ['crossed_fingers'],
  '👏': ['clap'],
  '🙌': ['raised_hands'],
  '🫶': ['heart_hands'],
  '🤝': ['handshake'],
  '🙏': ['pray'],
  '💪': ['muscle'],
  '🧠': ['brain'],
  '👀': ['eyes'],
  '🐛': ['bug'],
  '☕': ['coffee'],
  '🍕': ['pizza'],
  '🍺': ['beer'],
  '🍻': ['beers'],
  '🥂': ['clinking_glasses'],
  '🎯': ['dart', 'bullseye'],
  '🏆': ['trophy'],
  '⭐': ['star'],
  '💡': ['bulb'],
  '💯': ['100'],
  '✅': ['white_check_mark'],
  '❌': ['x'],
  '✔️': ['heavy_check_mark'],
  '☑️': ['ballot_box_with_check'],
  '⚠️': ['warning'],
  '💻': ['computer', 'laptop'],
  '📱': ['iphone'],
  '⏰': ['alarm_clock'],
  '📌': ['pushpin'],
  '📎': ['paperclip'],
  '📝': ['memo'],
  '📊': ['bar_chart'],
  '📈': ['chart_with_upwards_trend'],
  '📉': ['chart_with_downwards_trend'],
  '🔑': ['key'],
  '🔒': ['lock'],
  '🔓': ['unlock'],
};

const SEMVER_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const PINNED_V1_FILENAME = 'cldr-en-v1.json';

function stripVariationSelectors(value: string): string {
  return value.replace(/\uFE0F/g, '');
}

function formatCodePoints(value: string): string {
  return [...value].map((ch) => `U+${(ch.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}`).join(' ');
}

function defaultGridEmojis(): string[] {
  return [...new Set(Object.values(EMOJI_DATA).flatMap((category) => category.emoji))];
}

function defaultOutputPath(): string {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(scriptDir, '..', 'public', 'emoji', PINNED_V1_FILENAME);
}

function validateCldrVersion(version: string): void {
  if (!SEMVER_RE.test(version)) {
    throw new Error(`Invalid CLDR version ${JSON.stringify(version)}: expected semver X.Y.Z (e.g. ${CLDR_VERSION})`);
  }
}

function validateCldrIdentity(identity: CldrIdentity | undefined, label: string, version: string): void {
  if (!identity || typeof identity !== 'object') {
    throw new Error(`Invalid CLDR ${label} JSON: missing identity metadata`);
  }
  if (identity.language !== 'en') {
    throw new Error(
      `Invalid CLDR ${label} JSON: expected English identity.language="en", got ${JSON.stringify(identity.language ?? null)}`,
    );
  }
  for (const field of ['territory', 'script', 'variant'] as const) {
    if (identity[field] !== undefined && identity[field] !== '') {
      throw new Error(
        `Invalid CLDR ${label} JSON: expected generic English locale without identity.${field} (got ${JSON.stringify(identity[field])})`,
      );
    }
  }
  const cldrVersion = identity.version?._cldrVersion;
  if (cldrVersion !== undefined) {
    const major = version.split('.')[0];
    if (cldrVersion !== version && cldrVersion !== major) {
      throw new Error(
        `Invalid CLDR ${label} JSON: identity.version._cldrVersion=${JSON.stringify(cldrVersion)} does not match expected CLDR version ${version}`,
      );
    }
  }
}

function assertMutableOutputTarget(outPath: string, version: string): void {
  const isPinnedV1 =
    path.resolve(outPath).toLowerCase() === path.resolve(defaultOutputPath()).toLowerCase() ||
    path.basename(outPath).toLowerCase() === PINNED_V1_FILENAME.toLowerCase();
  if (isPinnedV1 && version !== CLDR_VERSION) {
    throw new Error(
      `Refusing to write CLDR ${version} to ${outPath}: ${PINNED_V1_FILENAME} is pinned to CLDR ${CLDR_VERSION}; upgrades require a new versioned filename (e.g. cldr-en-v2.json).`,
    );
  }
}

function buildAliasMap(
  emojis: readonly string[],
  legacyAliases: Readonly<Record<string, string>>,
): Map<string, string[]> {
  const gridSet = new Set(emojis);
  const byEmoji = new Map<string, Set<string>>();
  const addAlias = (emoji: string, rawAlias: string) => {
    if (!gridSet.has(emoji)) return;
    const normalized = normalizeEmojiQuery(rawAlias);
    if (!normalized) return;
    let bucket = byEmoji.get(emoji);
    if (!bucket) {
      bucket = new Set<string>();
      byEmoji.set(emoji, bucket);
    }
    bucket.add(normalized);
  };

  for (const [alias, emoji] of Object.entries(legacyAliases)) {
    addAlias(emoji, alias);
  }
  for (const [emoji, aliases] of Object.entries(EXPLICIT_SHORTCODE_ALIASES)) {
    for (const alias of aliases) {
      addAlias(emoji, alias);
    }
  }

  const sorted = new Map<string, string[]>();
  for (const [emoji, bucket] of byEmoji.entries()) {
    sorted.set(emoji, [...bucket].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  }
  return sorted;
}

function lookupCldrRecord(
  emoji: string,
  annotations: Record<string, CldrAnnotationRecord>,
  derived: Record<string, CldrAnnotationRecord>,
): CldrAnnotationRecord | null {
  const stripped = stripVariationSelectors(emoji);
  const candidates = stripped === emoji ? [emoji] : [emoji, stripped];
  for (const key of candidates) {
    const base = annotations[key];
    const extra = derived[key];
    if (base || extra) {
      const tts = base?.tts?.length ? base.tts : extra?.tts;
      const keywords = [
        ...(base?.default ?? []),
        ...(extra?.default ?? []),
      ];
      return { tts, default: keywords };
    }
  }
  return null;
}

export function buildEmojiSearchIndex(options: {
  annotations: CldrAnnotationsFile;
  derived: CldrAnnotationsDerivedFile;
  emojis?: readonly string[];
  legacyAliases?: Readonly<Record<string, string>>;
  version?: string;
}): EmojiSearchIndex {
  const version = options.version ?? CLDR_VERSION;
  validateCldrVersion(version);
  validateCldrIdentity(options.annotations.annotations?.identity, 'annotations', version);
  validateCldrIdentity(options.derived.annotationsDerived?.identity, 'annotationsDerived', version);

  const baseMap = options.annotations.annotations?.annotations;
  const derivedMap = options.derived.annotationsDerived?.annotations;
  if (!baseMap || typeof baseMap !== 'object') {
    throw new Error('Invalid CLDR annotations JSON: expected annotations.annotations object');
  }
  if (!derivedMap || typeof derivedMap !== 'object') {
    throw new Error('Invalid CLDR derived annotations JSON: expected annotationsDerived.annotations object');
  }

  const emojis = options.emojis ?? defaultGridEmojis();
  const legacyAliases = options.legacyAliases ?? LEGACY_REACTION_ALIASES;

  const distinctEmojis: string[] = [];
  const seen = new Set<string>();
  for (const emoji of emojis) {
    if (!seen.has(emoji)) {
      seen.add(emoji);
      distinctEmojis.push(emoji);
    }
  }

  const aliasMap = buildAliasMap(distinctEmojis, legacyAliases);
  const missing: string[] = [];
  const entries: EmojiIndexEntry[] = [];

  for (const emoji of distinctEmojis) {
    const record = lookupCldrRecord(emoji, baseMap, derivedMap);
    const rawName = record?.tts?.[0] ?? '';
    const name = normalizeEmojiQuery(rawName);
    if (!record || !name) {
      missing.push(`${emoji} (${formatCodePoints(emoji)})`);
      continue;
    }

    const keywordSet = new Set<string>();
    for (const rawKeyword of record.default ?? []) {
      const normalized = normalizeEmojiQuery(rawKeyword);
      if (normalized) keywordSet.add(normalized);
    }
    const keywords = [...keywordSet].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const aliases = aliasMap.get(emoji) ?? [];

    entries.push({ emoji, name, aliases, keywords });
  }

  if (missing.length > 0) {
    throw new Error(`Missing CLDR English annotations for ${missing.length} emoji(s): ${missing.join(', ')}`);
  }

  return {
    schemaVersion: 1,
    locale: 'en',
    source: {
      name: CLDR_SOURCE_NAME,
      version,
      attribution: CLDR_ATTRIBUTION,
      license: CLDR_LICENSE,
      licenseNotice: CLDR_LICENSE_NOTICE,
    },
    entries,
  };
}

/** Deterministic compact-per-entry JSON serialization with trailing LF. */
export function serializeEmojiSearchIndex(index: EmojiSearchIndex): string {
  const header = [
    '{',
    `  "schemaVersion": ${JSON.stringify(index.schemaVersion)},`,
    `  "locale": ${JSON.stringify(index.locale)},`,
    '  "source": {',
    `    "name": ${JSON.stringify(index.source.name)},`,
    `    "version": ${JSON.stringify(index.source.version)},`,
    `    "attribution": ${JSON.stringify(index.source.attribution)},`,
    `    "license": ${JSON.stringify(index.source.license)},`,
    `    "licenseNotice": ${JSON.stringify(index.source.licenseNotice)}`,
    '  },',
    '  "entries": [',
  ];
  const rows = index.entries.map((entry, idx) => {
    const comma = idx < index.entries.length - 1 ? ',' : '';
    return `    ${JSON.stringify({
      emoji: entry.emoji,
      name: entry.name,
      aliases: entry.aliases,
      keywords: entry.keywords,
    })}${comma}`;
  });
  return [...header, ...rows, '  ]', '}', ''].join('\n');
}

export function generateEmojiIndexFiles(options: {
  annotationsPath: string;
  derivedPath: string;
  outPath?: string;
  emojis?: readonly string[];
  legacyAliases?: Readonly<Record<string, string>>;
  version?: string;
}): { index: EmojiSearchIndex; json: string; outPath: string } {
  const version = options.version ?? CLDR_VERSION;
  const outPath = options.outPath ?? defaultOutputPath();
  validateCldrVersion(version);
  assertMutableOutputTarget(outPath, version);

  const annotations = JSON.parse(readFileSync(options.annotationsPath, 'utf8')) as CldrAnnotationsFile;
  const derived = JSON.parse(readFileSync(options.derivedPath, 'utf8')) as CldrAnnotationsDerivedFile;
  const index = buildEmojiSearchIndex({
    annotations,
    derived,
    emojis: options.emojis,
    legacyAliases: options.legacyAliases,
    version,
  });
  const json = serializeEmojiSearchIndex(index);
  mkdirSync(path.dirname(outPath), { recursive: true });
  writeFileSync(outPath, json, 'utf8');
  return { index, json, outPath };
}

function parseCliArgs(argv: readonly string[]): {
  annotationsPath: string;
  derivedPath: string;
  outPath: string;
  version: string;
} {
  let annotationsPath = '';
  let derivedPath = '';
  let outPath = defaultOutputPath();
  let version = CLDR_VERSION;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const next = argv[i + 1];
    if (arg === '--annotations' && next) {
      annotationsPath = next;
      i += 1;
    } else if (arg === '--derived' && next) {
      derivedPath = next;
      i += 1;
    } else if (arg === '--out' && next) {
      outPath = next;
      i += 1;
    } else if (arg === '--version' && next) {
      version = next;
      i += 1;
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }

  if (!annotationsPath || !derivedPath) {
    throw new Error(
      'Usage: tsx apps/web/scripts/generate-emoji-index.ts --annotations <local-annotations.json> --derived <local-derived.json> [--out <output.json>] [--version 47.0.0]',
    );
  }
  return { annotationsPath, derivedPath, outPath, version };
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  return path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url));
}

if (isDirectExecution()) {
  const args = parseCliArgs(process.argv.slice(2));
  const result = generateEmojiIndexFiles(args);
  process.stdout.write(
    `Generated ${result.outPath} (${result.index.entries.length} entries, CLDR ${result.index.source.version}, ${Buffer.byteLength(result.json, 'utf8')} bytes)\n`,
  );
}
