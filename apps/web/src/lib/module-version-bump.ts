import { nextPatchVersion } from '@deft/shared/modules';
import { stoppedRemindersText } from './app-date-reminders';
import {
  ModuleManifestError,
  formatModuleManifestError,
  moduleUpdateError,
  previewModuleManifestJson,
  type ModuleManifestPreview,
} from './modules';

/**
 * Editing an installed app in the browser: check the edited app file, bump
 * its version when the person did not, and save it as an update guarded by
 * the active digest (If-Match), so a stale editor never overwrites a newer
 * version.
 */

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

/** The next version after `active`: 1.2.3 → 1.2.4, and 1.2.3-beta.1 → 1.2.3. The server suggests the same one. */
export { nextPatchVersion };

function compareNumeric(left: string, right: string): number {
  const difference = BigInt(left) - BigInt(right);
  return difference === 0n ? 0 : difference < 0n ? -1 : 1;
}

/**
 * Semantic-version precedence: negative, zero or positive, or null when either
 * is not a version. Build metadata (+...) does not count, as on the server.
 */
export function compareVersions(left: string, right: string): number | null {
  const a = SEMVER.exec(left.trim());
  const b = SEMVER.exec(right.trim());
  if (!a || !b) return null;
  for (let index = 1; index <= 3; index += 1) {
    const difference = compareNumeric(a[index]!, b[index]!);
    if (difference !== 0) return difference;
  }
  const aPre = a[4]?.split('.') ?? [];
  const bPre = b[4]?.split('.') ?? [];
  if (aPre.length === 0 || bPre.length === 0) return bPre.length - aPre.length;
  for (let index = 0; index < Math.max(aPre.length, bPre.length); index += 1) {
    const x = aPre[index];
    const y = bPre[index];
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    if (x === y) continue;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) return compareNumeric(x, y);
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

function topLevelVersion(source: string): string | null {
  try {
    const value = JSON.parse(source) as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const version = (value as { version?: unknown }).version;
    return typeof version === 'string' ? version : null;
  } catch {
    return null;
  }
}

/**
 * The edited source with its version bumped to the next patch when it still
 * equals the active version. Anything else (a version the person already
 * changed, or text that is not JSON) is returned as it is, for the check to
 * explain. The rest of the text keeps its formatting.
 */
export function bumpPatchIfUnchanged(edited: string, activeVersion: string): string {
  if (topLevelVersion(edited) !== activeVersion) return edited;
  const next = nextPatchVersion(activeVersion);
  if (!next) return edited;
  const span = topLevelStringValueSpan(edited, 'version');
  if (span) {
    const replaced = `${edited.slice(0, span.start)}${JSON.stringify(next)}${edited.slice(span.end)}`;
    if (topLevelVersion(replaced) === next) return replaced;
  }
  // Only reached for text the scanner cannot follow: rewrite the whole file.
  const value = JSON.parse(edited) as Record<string, unknown>;
  return `${JSON.stringify({ ...value, version: next }, null, 2)}\n`;
}

/**
 * Where the string value of a top-level key sits in JSON text, found by
 * walking the text with string and nesting awareness, so a nested key of the
 * same name, or the key written with escapes, cannot mislead it.
 */
function topLevelStringValueSpan(source: string, wanted: string): { start: number; end: number } | null {
  let depth = 0;
  let expectKey = false;
  let currentKey: string | null = null;
  let index = 0;
  while (index < source.length) {
    const char = source[index]!;
    if (char === '"') {
      const start = index;
      index += 1;
      while (index < source.length && source[index] !== '"') index += source[index] === '\\' ? 2 : 1;
      const end = index + 1;
      if (depth === 1) {
        if (expectKey) {
          try {
            currentKey = JSON.parse(source.slice(start, end)) as string;
          } catch {
            return null;
          }
          expectKey = false;
        } else if (currentKey === wanted) {
          return { start, end };
        }
      }
      index = end;
      continue;
    }
    if (char === '{' || char === '[') {
      depth += 1;
      if (depth === 1) expectKey = char === '{';
    } else if (char === '}' || char === ']') {
      depth -= 1;
    } else if (char === ',' && depth === 1) {
      expectKey = true;
      currentKey = null;
    }
    index += 1;
  }
  return null;
}

export type ModuleManifestEditCheck =
  | { ok: true; preview: ModuleManifestPreview; source: string; bumped: boolean }
  | { ok: false; lines: string[] };

/**
 * Check an edited app file the way the server will: valid, the same id and
 * slug as the installed app, and a newer version (bumped for the person when
 * they left it unchanged).
 */
export async function checkModuleManifestEdit(
  source: string,
  active: { version: string; moduleId?: string; slug?: string },
): Promise<ModuleManifestEditCheck> {
  const bumpedSource = bumpPatchIfUnchanged(source, active.version);
  try {
    const preview = await previewModuleManifestJson(bumpedSource);
    const order = compareVersions(preview.version, active.version);
    if (order !== null && order <= 0) {
      const next = nextPatchVersion(active.version);
      return {
        ok: false,
        lines: [`version: must be higher than the installed ${active.version}${next ? `, such as ${next}` : ''}`],
      };
    }
    if ((active.moduleId && preview.moduleId !== active.moduleId) || (active.slug && preview.slug !== active.slug)) {
      return {
        ok: false,
        lines: [`The app file id and slug cannot change. Keep id "${active.moduleId ?? preview.moduleId}" and slug "${active.slug ?? preview.slug}".`],
      };
    }
    return { ok: true, preview, source: bumpedSource, bumped: bumpedSource !== source };
  } catch (error) {
    if (error instanceof ModuleManifestError) return { ok: false, lines: error.lines };
    return { ok: false, lines: formatModuleManifestError(error, bumpedSource).split('\n') };
  }
}

type Fetcher = (path: string, init: RequestInit) => Promise<Response>;

async function defaultFetch(path: string, init: RequestInit): Promise<Response> {
  const { api } = await import('./api');
  return api.fetch(path, init);
}

const CHECK_TIMEOUT_MS = 60_000;

/**
 * Asks the server for a Check, and stops waiting after a minute. A Check saves
 * nothing, so nothing is lost with it.
 */
export async function fetchModuleCheck(path: string, init: RequestInit, fetcher: Fetcher = defaultFetch): Promise<Response> {
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error('The check took too long and could not be finished. Nothing was saved. Try again.'));
      stop.abort();
    }, CHECK_TIMEOUT_MS);
  });
  const answer = async () => {
    const response = await fetcher(path, { ...init, signal: stop.signal });
    return new Response(await response.text(), { status: response.status, headers: response.headers });
  };
  try {
    return await Promise.race([answer(), late]);
  } finally {
    clearTimeout(timer);
  }
}

export type ModuleManifestSaveResult = {
  version: string;
  /** The text that was saved (bumped when needed), to keep in the editor. */
  source: string;
  module: unknown;
  /** The reminders that the update stopped, as a sentence with a space before it, or nothing. */
  stopped: string;
};

type ModuleManifestEdit = {
  slug: string;
  source: string;
  activeDigest: string;
  activeVersion: string;
  moduleId?: string;
  fetch?: Fetcher;
};

/** Checks the file here, then sends it to the server's update, or to the same update that is only tried. */
async function sendModuleManifestEdit(options: ModuleManifestEdit, path: 'upgrade' | 'upgrade/check') {
  const check = await checkModuleManifestEdit(options.source, {
    version: options.activeVersion,
    moduleId: options.moduleId,
    slug: options.slug,
  });
  if (!check.ok) return check;
  const address = `/api/modules/${encodeURIComponent(options.slug)}/${path}`;
  const init = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'If-Match': options.activeDigest },
    body: check.source,
  };
  const trying = path === 'upgrade/check';
  const response = await (trying ? fetchModuleCheck(address, init, options.fetch) : (options.fetch ?? defaultFetch)(address, init));
  if (response.ok) return { ...check, response };
  return { ok: false as const, lines: (await moduleUpdateError(response, `Unable to ${trying ? 'check' : 'save'} ${check.preview.name}.`)).split('\n') };
}

/** Whether Save would work now: the server tries the same update and takes it back. Nothing is saved. */
export async function tryModuleManifestEdit(options: ModuleManifestEdit): Promise<{ ok: true; preview: ModuleManifestPreview; stopped: string } | { ok: false; lines: string[] }> {
  const check = await sendModuleManifestEdit(options, 'upgrade/check');
  if (!check.ok) return check;
  return { ok: true, preview: check.preview, stopped: stoppedRemindersText(await check.response.json().catch(() => null), true) };
}

/**
 * Save an edited app file as an update. Checks it first, bumps the patch
 * version when needed, and sends the active digest as If-Match. Throws an
 * Error with readable text: the check's lines, or the server's (which name
 * the records that do not fit a new version).
 */
export async function saveModuleManifestEdit(options: ModuleManifestEdit): Promise<ModuleManifestSaveResult> {
  const check = await sendModuleManifestEdit(options, 'upgrade');
  if (!check.ok) throw new Error(check.lines.join('\n'));
  const body = await check.response.json().catch(() => ({})) as { module?: unknown };
  return { version: check.preview.version, source: check.source, module: body.module ?? null, stopped: stoppedRemindersText(body) };
}
