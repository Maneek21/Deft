import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EmojiIndexEntry, EmojiSearchIndex } from '../src/lib/emoji-data';

export const CLDR_VERSION = '47.0.0';
export const CLDR_SOURCE_NAME = 'Unicode CLDR JSON (cldr-annotations-full, cldr-annotations-derived-full)';
export const CLDR_ATTRIBUTION = 'Unicode CLDR English Emoji Annotations — Copyright © Unicode, Inc. (https://cldr.unicode.org/)';
export const CLDR_LICENSE = 'Unicode License v3 (Unicode-3.0) — https://www.unicode.org/license.txt';

export type CldrAnnotationRecord = {
  default?: string[];
  tts?: string[];
};

export type CldrAnnotationsFile = {
  annotations?: {
    identity?: { language?: string };
    annotations?: Record<string, CldrAnnotationRecord>;
  };
};

export type CldrAnnotationsDerivedFile = {
  annotationsDerived?: {
    identity?: { language?: string };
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

const MINUS_ONE_SENTINEL = '\u0000MINUS1\u0000';

function stripVariationSelectors(value: string): string {
  return value.replace(/\uFE0F/g, '');
}

function normalizeToken(value: string): string {
  const stripped = value.trim().replace(/^:+|:+$/g, '').trim().toLowerCase();
  if (!stripped) return '';
  if (stripped === '+1' || stripped === '-1') return stripped;
  return stripped
    .replace(/(^|[\s_])-1(?=$|[\s_])/g, `$1${MINUS_ONE_SENTINEL}`)
    .replace(/[-_\s]+/g, ' ')
    .replaceAll(MINUS_ONE_SENTINEL, '-1')
    .trim();
}

function formatCodePoints(value: string): string {
  return [...value].map((ch) => `U+${(ch.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}`).join(' ');
}

/** Extract the distinct selectable grid emojis in deterministic category order from emoji-data.ts source. */
export function extractGridEmojisFromSource(source: string): string[] {
  const blockMatch = source.match(/export const EMOJI_DATA[\s\S]*?\n\};/);
  if (!blockMatch) {
    throw new Error('Could not locate EMOJI_DATA block in emoji-data.ts');
  }
  const seen = new Set<string>();
  const emojis: string[] = [];
  for (const arrayMatch of blockMatch[0].matchAll(/emoji:\s*\[([^\]]*)\]/g)) {
    for (const itemMatch of arrayMatch[1]!.matchAll(/'([^']+)'/g)) {
      const emoji = itemMatch[1]!;
      if (!seen.has(emoji)) {
        seen.add(emoji);
        emojis.push(emoji);
      }
    }
  }
  if (emojis.length === 0) {
    throw new Error('Extracted zero grid emojis from EMOJI_DATA');
  }
  return emojis;
}

/** Extract LEGACY_REACTION_ALIASES entries from emoji-data.ts source. */
export function extractLegacyAliasesFromSource(source: string): Record<string, string> {
  const blockMatch = source.match(/export const LEGACY_REACTION_ALIASES[\s\S]*?\n\};/);
  if (!blockMatch) {
    throw new Error('Could not locate LEGACY_REACTION_ALIASES block in emoji-data.ts');
  }
  const aliases: Record<string, string> = {};
  for (const match of blockMatch[0].matchAll(/(?:'([^']+)'|([a-zA-Z0-9_]+))\s*:\s*'([^']+)'/g)) {
    const key = match[1] ?? match[2];
    const emoji = match[3];
    if (key && emoji) aliases[key] = emoji;
  }
  return aliases;
}

function defaultEmojiDataPath(): string {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(scriptDir, '..', 'src', 'lib', 'emoji-data.ts');
}

function defaultOutputPath(): string {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(scriptDir, '..', 'public', 'emoji', 'cldr-en-v1.json');
}

function buildAliasMap(
  emojis: readonly string[],
  legacyAliases: Readonly<Record<string, string>>,
): Map<string, string[]> {
  const gridSet = new Set(emojis);
  const byEmoji = new Map<string, Set<string>>();
  const addAlias = (emoji: string, rawAlias: string) => {
    if (!gridSet.has(emoji)) return;
    const normalized = normalizeToken(rawAlias);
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
  const baseMap = options.annotations.annotations?.annotations;
  const derivedMap = options.derived.annotationsDerived?.annotations;
  if (!baseMap || typeof baseMap !== 'object') {
    throw new Error('Invalid CLDR annotations JSON: expected annotations.annotations object');
  }
  if (!derivedMap || typeof derivedMap !== 'object') {
    throw new Error('Invalid CLDR derived annotations JSON: expected annotationsDerived.annotations object');
  }

  let emojis: readonly string[];
  let legacyAliases: Readonly<Record<string, string>>;
  if (options.emojis && options.legacyAliases) {
    emojis = options.emojis;
    legacyAliases = options.legacyAliases;
  } else {
    const emojiDataSource = readFileSync(defaultEmojiDataPath(), 'utf8');
    emojis = options.emojis ?? extractGridEmojisFromSource(emojiDataSource);
    legacyAliases = options.legacyAliases ?? extractLegacyAliasesFromSource(emojiDataSource);
  }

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
    const name = normalizeToken(rawName);
    if (!record || !name) {
      missing.push(`${emoji} (${formatCodePoints(emoji)})`);
      continue;
    }

    const keywordSet = new Set<string>();
    for (const rawKeyword of record.default ?? []) {
      const normalized = normalizeToken(rawKeyword);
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
      version: options.version ?? CLDR_VERSION,
      attribution: CLDR_ATTRIBUTION,
      license: CLDR_LICENSE,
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
    `    "license": ${JSON.stringify(index.source.license)}`,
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
  const annotations = JSON.parse(readFileSync(options.annotationsPath, 'utf8')) as CldrAnnotationsFile;
  const derived = JSON.parse(readFileSync(options.derivedPath, 'utf8')) as CldrAnnotationsDerivedFile;
  const index = buildEmojiSearchIndex({
    annotations,
    derived,
    emojis: options.emojis,
    legacyAliases: options.legacyAliases,
    version: options.version,
  });
  const json = serializeEmojiSearchIndex(index);
  const outPath = options.outPath ?? defaultOutputPath();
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
      'Usage: node apps/web/scripts/generate-emoji-index.ts --annotations <local-annotations.json> --derived <local-derived.json> [--out <output.json>] [--version 47.0.0]',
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
