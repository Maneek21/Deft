import createDOMPurify from 'dompurify';
import { isOwnPicture, pictureLink, pictureWords } from './own-pictures';

const ALLOWED_TAGS = [
  'p', 'br', 'strong', 'em', 's', 'del', 'code', 'pre', 'blockquote',
  'ul', 'ol', 'li', 'a', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'span', 'div', 'img', 'table', 'colgroup', 'col', 'thead', 'tbody', 'tr', 'th', 'td',
  'hr', 'sub', 'sup', 'mark',
];

const ALLOWED_ATTR = [
  'href', 'target', 'rel', 'class', 'style', 'src', 'alt', 'title',
  'data-mention-id', 'data-mention-name', 'data-type',
  'colspan', 'rowspan', 'colwidth',
  'data-deft-ref-kind', 'data-deft-ref-id',
];

type Purifier = ReturnType<typeof createDOMPurify>;
type PurifierWindow = NonNullable<Parameters<typeof createDOMPurify>[0]>;

/** The window members the sanitizer reads. A browser `window` satisfies it. */
export type SanitizeWindowLike = PurifierWindow & {
  document: Document;
  location?: { origin?: string } | null;
};

// One purifier per window, so this module never adds hooks or settings to
// the shared DOMPurify instance that other code may use.
const purifiers = new WeakMap<object, Purifier>();

function purifierFor(win: SanitizeWindowLike): Purifier {
  let purifier = purifiers.get(win);
  if (!purifier) {
    purifier = createDOMPurify(win);
    purifiers.set(win, purifier);
  }
  return purifier;
}

// ── Links ────────────────────────────────────────────────────────────────

function httpOrigin(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.origin : null;
  } catch {
    return null;
  }
}

const FALLBACK_APP_ORIGIN = 'https://deft.invalid';

/**
 * True only for an http(s) URL that resolves to another origin. Relative paths,
 * hash and query links, same-origin URLs and other schemes are in-app or
 * handled by the browser, and keep same-tab navigation.
 */
export function isExternalHttpHref(href: string, currentOrigin?: string | null): boolean {
  if (typeof href !== 'string') return false;
  const trimmed = href.trim();
  if (!trimmed) return false;
  const base = httpOrigin(currentOrigin) ?? FALLBACK_APP_ORIGIN;
  let parsed: URL;
  try {
    parsed = new URL(trimmed, base);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  return parsed.origin !== base;
}

function normalizeLink(anchor: Element, currentOrigin: string | null): void {
  const href = anchor.getAttribute('href');
  if (href !== null && isExternalHttpHref(href, currentOrigin)) {
    anchor.setAttribute('target', '_blank');
    anchor.setAttribute('rel', 'noopener noreferrer');
    return;
  }
  anchor.removeAttribute('target');
  anchor.removeAttribute('rel');
}

// ── Inline style ─────────────────────────────────────────────────────────

const MAX_STYLE_LENGTH = 2000;
const MAX_VALUE_LENGTH = 200;
const UNSUPPORTED_VALUE_TEXT = /\/\*|\*\/|[\\@{};!<>"'\u0000-\u001f\u007f]/;
const FUNCTION_CALL = /([a-z0-9_-]+)\s*\(/gi;
const ALLOWED_FUNCTIONS = new Set(['var', 'rgb', 'rgba']);
const VAR_REFERENCE = /var\(\s*--[a-z0-9-]+\s*\)/gi;

const COLOR_KEYWORDS = new Set([
  'transparent', 'currentcolor', 'inherit', 'black', 'white', 'gray', 'grey',
  'red', 'green', 'blue', 'yellow', 'orange', 'purple', 'navy', 'teal',
]);

const channelsInRange = (...channels: string[]) => channels.every(channel => Number(channel) <= 255);

function isSafeColor(value: string): boolean {
  if (/^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/.test(value)) return true;
  if (/^var\(\s*--[a-z0-9-]+\s*\)$/.test(value)) return true;
  const rgb = /^rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)$/.exec(value);
  if (rgb) return channelsInRange(rgb[1]!, rgb[2]!, rgb[3]!);
  const rgba = /^rgba\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(?:0|1|0?\.\d+|1\.0+)\s*\)$/.exec(value);
  if (rgba) return channelsInRange(rgba[1]!, rgba[2]!, rgba[3]!);
  return COLOR_KEYWORDS.has(value);
}

type UnitLimits = Partial<Record<'px' | 'pt' | 'rem' | 'em' | '%', number>>;

function isLength(value: string, limits: UnitLimits): boolean {
  if (value === '0') return true;
  const match = /^(\d+(?:\.\d+)?)(px|pt|rem|em|%)$/.exec(value);
  if (!match) return false;
  const max = limits[match[2] as keyof UnitLimits];
  return max !== undefined && Number(match[1]) <= max;
}

function isLengthList(value: string, limits: UnitLimits, allowAuto = false): boolean {
  const parts = value.split(/\s+/);
  return parts.length >= 1 && parts.length <= 4
    && parts.every(part => (allowAuto && part === 'auto') || isLength(part, limits));
}

const oneOf = (...choices: string[]) => {
  const set = new Set(choices);
  return (value: string) => set.has(value);
};

const FONT_SIZE: UnitLimits = { px: 96, pt: 96, rem: 6, em: 6, '%': 300 };
const SPACING: UnitLimits = { px: 120, rem: 8, em: 8 };
const RADIUS: UnitLimits = { px: 100, rem: 100, em: 100, '%': 100 };
const WIDTH: UnitLimits = { px: 4096, rem: 256, em: 256, '%': 100 };
const FONT_FAMILIES = new Set(['monospace', 'sans-serif', 'serif', 'system-ui', 'inherit']);

const isSpacing = (value: string) => isLengthList(value, SPACING);
const isMargin = (value: string) => isLengthList(value, SPACING, true);
const isRadius = (value: string) => isLengthList(value, RADIUS);
const isWidth = (value: string) => value === 'auto' || isLength(value, WIDTH);
const isListStyle = oneOf('none', 'disc', 'circle', 'square', 'decimal');
const isOverflow = oneOf('auto', 'hidden', 'scroll', 'clip');

function isBorder(value: string): boolean {
  if (value === 'none' || value === '0') return true;
  const match = /^(\S+)\s+(solid|dashed|dotted|none)\s+(.+)$/.exec(value);
  if (!match) return false;
  const width = match[1]!;
  const widthOk = width === '0' || (/^\d+(?:\.\d+)?px$/.test(width) && Number.parseFloat(width) <= 12);
  return widthOk && isSafeColor(match[3]!);
}

function isFontFamily(value: string): boolean {
  if (/^var\(\s*--[a-z0-9-]+\s*\)$/.test(value)) return true;
  return value.split(',').every(name => FONT_FAMILIES.has(name.trim()));
}

/** Only as a factor, so that a line is never lower than its letters, also where the text in it has another size. */
function isLineHeight(value: string): boolean {
  return value === 'normal' || (/^\d+(?:\.\d+)?$/.test(value) && Number(value) >= 1 && Number(value) <= 4);
}

const PROPERTY_RULES: Record<string, (value: string) => boolean> = {
  'color': isSafeColor,
  'background-color': isSafeColor,
  'border-color': isSafeColor,
  'background': isSafeColor,
  'font-size': value => isLength(value, FONT_SIZE),
  'font-weight': oneOf('normal', 'bold', 'bolder', 'lighter', '100', '200', '300', '400', '500', '600', '700', '800', '900'),
  'font-style': oneOf('normal', 'italic', 'oblique'),
  'font-family': isFontFamily,
  'line-height': isLineHeight,
  'text-decoration': oneOf('none', 'underline', 'line-through'),
  'text-align': oneOf('left', 'right', 'center', 'justify', 'start', 'end'),
  'vertical-align': oneOf('top', 'middle', 'bottom', 'baseline'),
  'list-style': isListStyle,
  'list-style-type': isListStyle,
  'padding': isSpacing,
  'padding-top': isSpacing,
  'padding-right': isSpacing,
  'padding-bottom': isSpacing,
  'padding-left': isSpacing,
  'margin': isMargin,
  'margin-top': isMargin,
  'margin-right': isMargin,
  'margin-bottom': isMargin,
  'margin-left': isMargin,
  'border-radius': isRadius,
  'border-top-left-radius': isRadius,
  'border-top-right-radius': isRadius,
  'border-bottom-right-radius': isRadius,
  'border-bottom-left-radius': isRadius,
  'border': isBorder,
  'border-top': isBorder,
  'border-right': isBorder,
  'border-bottom': isBorder,
  'border-left': isBorder,
  'overflow-x': isOverflow,
  'overflow-y': isOverflow,
  'width': isWidth,
  'min-width': isWidth,
  'max-width': isWidth,
  'white-space': oneOf('normal', 'pre', 'pre-wrap', 'pre-line', 'nowrap'),
};

// Padding on a part of a line is drawn over the lines around it instead of moving them, so there it stays a chip's.
const LINE_TAGS = new Set(['a', 'code', 'del', 'em', 'img', 'mark', 's', 'span', 'strong', 'sub', 'sup']);
const isLinePadding = (value: string) => isLengthList(value, { px: 8 });

function hasOnlyAllowedFunctions(value: string): boolean {
  for (const match of value.matchAll(FUNCTION_CALL)) {
    if (!ALLOWED_FUNCTIONS.has(match[1]!.toLowerCase())) return false;
  }
  // Every var() must be a bare custom-property reference with no fallback.
  return !/var\s*\(/i.test(value.replace(VAR_REFERENCE, ''));
}

/**
 * Keep only the presentation declarations chat, task and note content uses
 * (colours, type, spacing, borders, widths). Parsed as text so the kept
 * declarations are emitted exactly as written, apart from trimming. `tag` is the element that carries them.
 */
export function sanitizeInlineStyle(raw: string, tag = 'p'): string {
  if (typeof raw !== 'string' || raw.length > MAX_STYLE_LENGTH) return '';
  const kept: string[] = [];
  for (const declaration of raw.split(';')) {
    const colon = declaration.indexOf(':');
    if (colon === -1) continue;
    const property = declaration.slice(0, colon).trim().toLowerCase();
    const value = declaration.slice(colon + 1).trim();
    const rule = Object.hasOwn(PROPERTY_RULES, property) ? PROPERTY_RULES[property] : undefined;
    if (!rule || !value || value.length > MAX_VALUE_LENGTH) continue;
    if (UNSUPPORTED_VALUE_TEXT.test(value) || !hasOnlyAllowedFunctions(value)) continue;
    if (!rule(value.toLowerCase())) continue;
    if (property.startsWith('padding') && LINE_TAGS.has(tag) && !isLinePadding(value.toLowerCase())) continue;
    kept.push(`${property}:${value}`);
  }
  return kept.join(';');
}

/**
 * All that a task preview keeps of an imported inline style: bold, italic, underline and strike-through, and that a
 * `<b>` is not bold (Google Docs puts the whole text in one). Written anew from the names of these looks, so nothing
 * else of the source, an address included, reaches the page.
 */
function taskTextStyle(element: Element): string {
  const raw = element.getAttribute('style') ?? '';
  if (raw.length > MAX_STYLE_LENGTH) return '';
  const boldTag = element.localName === 'b' || element.localName === 'strong';
  let weight = '';
  let slant = '';
  let line = '';
  for (const declaration of raw.toLowerCase().split(';')) {
    const colon = declaration.indexOf(':');
    const property = declaration.slice(0, colon).trim();
    const value = declaration.slice(colon + 1).trim();
    if (property === 'font-weight') {
      weight = /^(?:bold|bolder|[6-9]00)$/.test(value) ? 'font-weight:bold'
        : boldTag && /^(?:normal|[1-5]00)$/.test(value) ? 'font-weight:normal' : '';
    } else if (property === 'font-style') {
      slant = value === 'italic' || value === 'oblique' ? 'font-style:italic' : '';
    } else if (property === 'text-decoration') {
      const lines = ['underline', 'line-through'].filter(name => value.split(/\s+/).includes(name));
      line = lines.length ? `text-decoration:${lines.join(' ')}` : '';
    }
  }
  return [weight, slant, line].filter(Boolean).join(';');
}

function normalizeStyle(element: Element, task: boolean): void {
  const cleaned = task ? taskTextStyle(element) : sanitizeInlineStyle(element.getAttribute('style') ?? '', element.localName);
  if (cleaned) element.setAttribute('style', cleaned);
  else element.removeAttribute('style');
}

function normalizeColwidth(element: Element): void {
  const tag = element.tagName.toLowerCase();
  const value = element.getAttribute('colwidth');
  if ((tag !== 'td' && tag !== 'th') || value === null || !/^\d{1,4}(?:,\d{1,4})*$/.test(value)) {
    element.removeAttribute('colwidth');
  }
}

// Task HTML also comes from imports. The editor writes these classes and no
// others. Other app classes can hide content or position it over the UI.
const TASK_CLASSES: Record<string, string[]> = {
  div: ['deft-callout', 'deft-callout-body', 'deft-toggle-content'],
  span: ['deft-callout-emoji'],
  details: ['deft-toggle'],
  summary: ['deft-toggle-summary'],
  pre: ['deft-code-block'],
  code: ['deft-inline-code'],
};

// Everywhere else (messages, answers of Defty) the text keeps the classes that the message box, the Markdown
// renderer and the mention chips write, and no others, for the same reason.
const TEXT_CLASSES = new Set([
  'deft-quote', 'deft-link', 'deft-code-block', 'deft-inline-code',
  'px-1', 'px-1.5', 'py-0.5', 'rounded', 'text-[12px]', 'text-[13px]', 'font-medium', 'inline-flex', 'items-center', 'gap-1', 'underline',
]);

function keepClasses(fragment: DocumentFragment, isAllowed: (name: string, element: Element) => boolean | undefined) {
  for (const element of fragment.querySelectorAll('[class]')) {
    const classes = (element.getAttribute('class') ?? '').split(/\s+/).filter(name => isAllowed(name, element));
    if (classes.length) element.setAttribute('class', classes.join(' '));
    else element.removeAttribute('class');
  }
}

/** Puts a picture's description in its place. */
function describePicture(image: Element) {
  image.parentNode?.replaceChild(image.ownerDocument.createTextNode(pictureWords(image.getAttribute('alt'))), image);
}

/** Puts a link to a picture in its place, or its description where there can be no link. */
function linkPicture(image: Element) {
  const link = image.closest('a') ? null : pictureLink(image.getAttribute('src'), image.getAttribute('alt'));
  if (!link) return describePicture(image);
  const anchor = image.ownerDocument.createElement('a');
  anchor.setAttribute('href', link.href);
  anchor.textContent = link.words;
  image.parentNode?.replaceChild(anchor, image);
}

function normalizeTaskPreview(fragment: DocumentFragment, origin: string | null) {
  keepClasses(fragment, (name, element) => TASK_CLASSES[element.localName]?.includes(name));
  for (const image of fragment.querySelectorAll('img')) {
    const src = image.getAttribute('src')?.trim();
    if (src && origin && !src.startsWith('//')) {
      try {
        const url = new URL(src, origin);
        if ((url.protocol === 'http:' || url.protocol === 'https:') && url.origin === origin) continue;
      } catch { /* Show the description of the image instead. */ }
    }
    describePicture(image);
  }

  // An imported callout may omit the wrappers the editor normally writes.
  for (const callout of fragment.querySelectorAll('div[data-callout]')) {
    callout.classList.add('deft-callout');
    if (Array.from(callout.children).some(child => child.classList.contains('deft-callout-emoji'))) continue;
    const emoji = fragment.ownerDocument.createElement('span');
    emoji.className = 'deft-callout-emoji';
    emoji.textContent = callout.getAttribute('data-emoji') || '💡';
    const body = fragment.ownerDocument.createElement('div');
    body.className = 'deft-callout-body';
    Array.from(callout.childNodes).forEach(child => body.appendChild(child));
    callout.appendChild(emoji);
    callout.appendChild(body);
  }
}

// ── Entry point ──────────────────────────────────────────────────────────

/** `own-pictures`: a picture from another site is shown as a link to it, or as its description where there can be no link. */
export type SanitizeMode = 'task-description' | 'own-pictures';

/**
 * Sanitize rich text for `dangerouslySetInnerHTML`. Returns '' when no DOM
 * is available (for example during a server render). `domWindow` lets
 * tests supply a window.
 */
export function sanitizeHtml(dirty: string, domWindow?: SanitizeWindowLike, mode?: SanitizeMode): string {
  if (typeof dirty !== 'string') return '';
  const win: SanitizeWindowLike | undefined = domWindow ?? (typeof window !== 'undefined' ? window : undefined);
  if (!win) return '';
  const purifier = purifierFor(win);
  if (!purifier.isSupported) return '';

  const task = mode === 'task-description';
  const fragment = purifier.sanitize(dirty, {
    ALLOWED_TAGS: task ? [...ALLOWED_TAGS, 'details', 'summary', 'figure', 'figcaption', 'kbd', 'u', 'q', 'cite', 'samp', 'ins',
      'time', 'small', 'abbr', 'dl', 'dt', 'dd', 'caption', 'tfoot', 'b', 'i', 'strike',
      'article', 'section', 'aside', 'header', 'footer', 'main', 'address'] : ALLOWED_TAGS,
    ALLOWED_ATTR: task ? [...ALLOWED_ATTR, 'open', 'data-callout', 'data-emoji', 'loading', 'decoding',
      'scope', 'datetime', 'aria-label'] : ALLOWED_ATTR,
    ALLOW_ARIA_ATTR: !task,
    ALLOW_DATA_ATTR: false,
    RETURN_DOM_FRAGMENT: true,
  });
  if (!fragment) return '';

  fragment.querySelectorAll('[style]').forEach(element => normalizeStyle(element, task));
  fragment.querySelectorAll('[colwidth]').forEach(normalizeColwidth);
  const currentOrigin = httpOrigin(win.location?.origin);
  if (task) normalizeTaskPreview(fragment, currentOrigin);
  else keepClasses(fragment, name => TEXT_CLASSES.has(name));
  if (mode === 'own-pictures') {
    for (const image of fragment.querySelectorAll('img')) if (!isOwnPicture(image.getAttribute('src'), currentOrigin ?? undefined)) linkPicture(image);
  }
  fragment.querySelectorAll('a').forEach(anchor => normalizeLink(anchor, currentOrigin));

  const container = win.document.createElement('div');
  container.appendChild(fragment);
  return container.innerHTML;
}
