// The addresses in an answer that searched the web. An address on another site
// stays only when it is exactly one that the search returned or one that the
// asker wrote; any other keeps its text, or the site's name when it has none.
//
// Whatever a reader of the answer may turn into a link or a picture counts:
// Markdown links, pictures and reference definitions, bare addresses (also with
// `www.` alone), HTML tags and Deft's own file markers, with entities and
// backslash escapes read as the reader would. Code is not an exception. When it
// is unclear whether something is a link, it is treated as one.
import { characterEntities } from 'character-entities';
import { isRichText } from './broadcast-text.js';

export type AnswerAddresses = {
  /** Addresses of other sites that may stay, as `URL.href` gives them. */
  pages: ReadonlySet<string>;
  /** Hosts of this Deft, with their port. */
  ownHosts: readonly string[];
};

type Verdict = { kind: 'own' } | { kind: 'page' } | { kind: 'other'; site: string };

const OWN: Verdict = { kind: 'own' };
const PAGE: Verdict = { kind: 'page' };
// What was decided stands in the text as one of these until the end, so that no later step reads it again.
const OPEN = '\uE000', CLOSE = '\uE001';
const PUNCTUATION = /^[!-/:-@[-`{-~]$/u;
const ENTITY = /^&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z][a-z0-9]{1,31});/iu;
/** How a message carries a file, as the chat reads it. */
const FILE_MARKER = /\[\[file:([^:]+):([^:]+):([^:]+):([^:]+):([^\]]+)\]\]/gu;
const FILE_MARKER_HERE = new RegExp(FILE_MARKER.source, 'uy');
/** Punctuation that ends a sentence, not an address. */
const TRAILING = /[.,:;!?'")\]*_~]$/u;

function entity(body: string): string | null {
  if (body[0] !== '#') return characterEntities[body] ?? null;
  const code = /^#x/iu.test(body) ? parseInt(body.slice(2), 16) : Number(body.slice(1));
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : null;
}

const decodeAttribute = (value: string) => value.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z][a-z0-9]{1,31});?/giu,
  (whole, body: string) => (whole.endsWith(';') || body[0] === '#' ? entity(body) : null) ?? whole);
const decodeMarkdown = (value: string) => value.replace(/\\([!-/:-@[-`{-~])|&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z][a-z0-9]{1,31});/giu,
  (whole, escaped: string | undefined, body: string | undefined) => escaped ?? entity(body!) ?? whole);
const asText = (value: string) => value.replace(/[&<>[\]`\\]/gu, (char) => `&#${char.charCodeAt(0)};`);

/** The site's name as words: never something a reader makes a link of. */
function siteName(address: string): string {
  if (!/^(?:[a-z][a-z0-9+.-]*:)?[\\/]{2}|^https?:|^www\./iu.test(address)) return '';
  const authority = /^(?:[a-z][a-z0-9+.-]*:)?[\\/]*([^\\/?#]*)/iu.exec(address)?.[1] ?? '';
  let host = authority.slice(authority.lastIndexOf('@') + 1).replace(/:\d*$/u, '');
  try {
    host = new URL(`https://${host}`).hostname || host;
  } catch { /* The words as they are. */ }
  return host.replace(/[^\p{L}\p{M}\p{N}.-]/gu, '').replace(/^(?:www\.)+/iu, '').replace(/^\.+|\.+$/gu, '').replace(/^www$/iu, '');
}

function judge(address: string, allowed: AnswerAddresses): Verdict {
  const other: Verdict = { kind: 'other', site: siteName(address.trim()) };
  if (/[\\\p{Cc}\s]/u.test(address)) return other;
  if (/^https?:\/\//iu.test(address)) {
    try {
      const url = new URL(address);
      if (allowed.pages.has(url.href)) return PAGE;
      return allowed.ownHosts.includes(url.host) && !url.username && !url.password ? OWN : other;
    } catch {
      return other;
    }
  }
  if (/^mailto:[^?]*$/iu.test(address)) return OWN;
  // A path of this Deft. One that holds another address is not kept, so nothing can read that one on its own.
  return /^(?:[a-z][a-z0-9+.-]*:|\/\/)|:\/\/|www\.|\]/iu.test(address) ? other : OWN;
}

const ADDRESS = /(?:[a-z][a-z0-9+.-]{0,31}:\/\/|(?<![\p{L}\p{N}])www\.)[\p{L}\p{M}\p{N}.\-:@%_~![\]$&'()*+,;=]*(?:[/?#][!#$%&'()*+,\-./0-9:;=?@[\]_a-z~]*)?/giu;

/** An address without the punctuation that follows it in a sentence. */
function trimmed(run: string): string {
  let end = run;
  while (TRAILING.test(end)) {
    if (end.endsWith(')') && end.split('(').length >= end.split(')').length) break;
    end = end.slice(0, -1);
  }
  return end;
}
/** Nothing but the end of a sentence up to the next space, so a reader who makes a link of the bare address ends it in the right place. */
const SENTENCE_END = /^[.,:;!?'")\]]*(?:[ \t\r\n]|$)/u;
const withScheme = (run: string) => (/^www(?:\.|$)/iu.test(run) ? `http://${run}` : run);

/** Bare addresses, found in the text as it is read: `https&#58;//` and `https:\/\/` are addresses too. */
function bareAddresses(text: string, allowed: AnswerAddresses, html: boolean): string {
  let read = '';
  /** Where each character of `read` starts in `text`, and whether it stands there as itself. */
  const starts: number[] = [];
  const plain: boolean[] = [];
  for (let at = 0; at < text.length;) {
    let size = 1;
    let value = text[at]!;
    if (value === '\\' && PUNCTUATION.test(text[at + 1] ?? '')) {
      value = text[at + 1]!;
      size = 2;
    } else if (value === '&') {
      const match = ENTITY.exec(text.slice(at, at + 40));
      const decoded = match && entity(match[1]!);
      if (decoded) {
        value = decoded;
        size = match[0].length;
      }
    }
    for (let i = 0; i < value.length; i += 1) {
      starts.push(at);
      plain.push(size === 1);
    }
    read += value;
    at += size;
  }
  starts.push(text.length);

  let out = '';
  let done = 0;
  for (const match of read.matchAll(ADDRESS)) {
    let run = match[0];
    const from = match.index;
    // The start of an address on its own, as in "use https://".
    if (/^[a-z][a-z0-9+-]*:\/\/$/iu.test(run) && /^(?:\s|$)/u.test(read.slice(from + run.length))) continue;
    let verdict = judge(withScheme(run), allowed);
    let shorter = run;
    while (verdict.kind === 'other' && TRAILING.test(shorter)) {
      shorter = shorter.slice(0, -1);
      verdict = judge(withScheme(shorter), allowed);
    }
    if (verdict.kind === 'other') {
      const site = siteName(withScheme(trimmed(run)));
      if (site) run = trimmed(run);
      out += text.slice(done, starts[from]) + (site || run.replace(/:\/\//gu, ': ').replace(/www\./giu, 'www '));
    } else {
      run = shorter;
      // A reader ends an address at a space or at a sentence's end. Anything else that follows it directly
      // could become part of it, so there the address gets its own brackets, or a space where those are no Markdown.
      let next = from + run.length;
      /** What follows, an entity or an escape in it as `&`. */
      let after = '';
      while (next < read.length && after.length < 40 && read[next] !== OPEN && !(plain[next] && /[ \t\r\n]/u.test(read[next]!))) after += plain[next] ? read[next++] : (next += 1, '&');
      const before = text.slice(done, starts[from]);
      out += before + (SENTENCE_END.test(after) ? run
        : html || /^www\./iu.test(run) ? `${run} ` : `${before.endsWith('\\') ? ' ' : ''}<${run}>`);
    }
    done = starts[from + run.length]!;
  }
  return out + text.slice(done);
}

type Tag = { name: string; closing: boolean; attributes: Array<{ name: string; value: string | null }>; end: number };

/** A tag as a browser reads it, or null when it never ends or holds another `<`. */
function readTag(text: string, start: number): Tag | null {
  const head = /^<(\/?)([a-z][^\s/>]*)/iu.exec(text.slice(start, start + 200));
  if (!head || head[2]!.includes('<')) return null;
  const attributes: Tag['attributes'] = [];
  let at = start + head[0].length;
  for (;;) {
    while (/[\s/]/u.test(text[at] ?? '')) at += 1;
    if (at >= text.length || text[at] === '<') return null;
    if (text[at] === '>') return { name: head[2]!.toLowerCase(), closing: head[1] === '/', attributes, end: at + 1 };
    const nameStart = at;
    at += 1;
    while (at < text.length && !/[\s/>=<]/u.test(text[at]!)) at += 1;
    const name = text.slice(nameStart, at).toLowerCase();
    while (/\s/u.test(text[at] ?? '')) at += 1;
    let value: string | null = null;
    if (text[at] === '=') {
      at += 1;
      while (/\s/u.test(text[at] ?? '')) at += 1;
      const quote = text[at] === '"' || text[at] === "'" ? text[at]! : null;
      const valueStart = quote ? at + 1 : at;
      if (quote) {
        at = text.indexOf(quote, valueStart);
        if (at < 0) return null;
      } else {
        while (at < text.length && !/[\s>]/u.test(text[at]!)) at += 1;
      }
      value = text.slice(valueStart, at);
      if (quote) at += 1;
      if (value.includes('<')) return null;
    }
    attributes.push({ name, value });
  }
}

/** The destination in `(…)` or after `[label]:`, with an optional title, as Markdown reads it. */
function readDestination(text: string, start: number, definition: boolean): { address: string; written: string; end: number; titleEnd: number } | null {
  /** Past spaces and at most one line break. */
  const space = (from: number) => {
    let at = from;
    for (let lines = 0; /[ \t\r\n]/u.test(text[at] ?? ''); at += 1) if (text[at] === '\n' && (lines += 1) > 1) break;
    return at;
  };
  let at = space(start);
  let raw = '';
  if (text[at] === '<') {
    at += 1;
    while (text[at] !== '>') {
      if (at >= text.length || text[at] === '\n' || text[at] === '<') return null;
      if (text[at] === '\\') raw += text[at++];
      raw += text[at++] ?? '';
    }
    at += 1;
  } else {
    for (let depth = 0; at < text.length && !/[\p{Cc} ]/u.test(text[at]!); at += 1) {
      if (text[at] === '\\' && PUNCTUATION.test(text[at + 1] ?? '')) raw += text[at++];
      else if (text[at] === '(' && (depth += 1) > 32) return null; // As Markdown does.
      else if (text[at] === ')' && (depth -= 1) < 0 && !definition) break;
      raw += text[at]!;
    }
  }
  const address = decodeMarkdown(raw);
  const written = text.slice(space(start), at);
  const addressEnd = at;
  const titleStart = space(at);
  const closing = titleStart > at ? { '"': '"', "'": "'", '(': ')' }[text[titleStart] ?? ''] : undefined;
  let titleEnd = -1;
  if (closing) {
    titleEnd = titleStart + 1;
    while (titleEnd < text.length && text[titleEnd] !== closing && !(closing === ')' && text[titleEnd] === '(')) titleEnd += text[titleEnd] === '\\' ? 2 : 1;
    titleEnd = text[titleEnd] === closing ? titleEnd + 1 : -1;
  }
  if (definition) {
    if (!raw) return null;
    const titled = titleEnd > 0 && /^[ \t]*(?:\r?\n|$)/u.test(text.slice(titleEnd, titleEnd + 200));
    return { address, written, end: addressEnd, titleEnd: titled ? titleEnd : addressEnd };
  }
  const end = space(titleEnd > 0 ? titleEnd : at);
  return text[end] === ')' ? { address, written, end: end + 1, titleEnd: end } : null;
}

const labelKey = (label: string) => label.trim().replace(/\s+/gu, ' ').toLowerCase().toUpperCase();

function once(source: string, allowed: AnswerAddresses): string {
  const text = source.replace(/[\uE000\uE001]/gu, '');
  const html = isRichText(text.replace(FILE_MARKER, '').trim());
  const kept: string[] = [];
  const keep = (value: string) => `${OPEN}${kept.push(value) - 1}${CLOSE}`;
  const parts: string[] = [];
  const brackets: Array<{ part: number; at: number; picture: boolean }> = [];
  const links: Array<{ part: number; site: string } | null> = [];
  const lostLabels = new Map<string, string>();
  const pageLabels = new Set<string>();
  /** A page's address in Markdown, in brackets where a reader could make it longer. */
  const written = (address: string, end: number) => (/^[^()<>\\\s]+$/u.test(address) && !/&#?\w+;/u.test(address)
    && SENTENCE_END.test(text.slice(end, end + 40)) ? address : `<${address.replace(/&/gu, '&amp;')}>`);
  const nothingSince = (part: number) => parts.slice(part + 1).join('').trim() === '';

  for (let at = 0; at < text.length;) {
    const char = text[at]!;
    if (char === '\\' && at + 1 < text.length && text[at + 1] !== '<') {
      parts.push(text.slice(at, at + 2));
      at += 2;
      continue;
    }
    if (char === '<') {
      const autolink = /^<([a-z][a-z0-9+.-]{1,31}:[^\s<>]*)>/iu.exec(text.slice(at, at + 4_100));
      if (autolink && /^(?:https?|ftp|mailto):/iu.test(autolink[1]!)) {
        const verdict = judge(decodeMarkdown(autolink[1]!), allowed);
        parts.push(verdict.kind === 'other' ? verdict.site : keep(autolink[0]));
        at += autolink[0].length;
        continue;
      }
      if (/^<\/?[a-z]/iu.test(text.slice(at, at + 3))) {
        const tag = readTag(text, at);
        if (!tag) {
          // Not a whole tag: shown as it is written, never read as one. A mention token (<@id|name>) starts otherwise.
          parts.push(html ? '&lt;' : '<');
          at += 1;
          continue;
        }
        const raw = text.slice(at, tag.end);
        // Markdown reads a tag more strictly than a browser: a link in here may count.
        if (!/^[a-z][a-z0-9-]*$/u.test(tag.name) || /\]\s*[(:[]/u.test(raw)) {
          parts.push(html ? '&lt;' : '<');
          at += 1;
          continue;
        }
        at = tag.end;
        const value = (name: string) => tag.attributes.find((attribute) => attribute.name === name)?.value ?? null;
        if (tag.name === 'a' && tag.closing) {
          const link = links.pop();
          if (!link) parts.push(raw);
          else if (nothingSince(link.part)) parts.push(link.site);
          continue;
        }
        if (tag.name === 'a' && value('href') !== null) {
          const address = decodeAttribute(value('href')!);
          const verdict = judge(address, allowed);
          links.push(verdict.kind === 'other' ? { part: parts.length, site: verdict.site } : null);
          parts.push(verdict.kind === 'other' ? '' : keep(`<a href="${address.replace(/&/gu, '&amp;').replace(/"/gu, '&quot;')}">`));
          continue;
        }
        if (tag.name === 'a' && !tag.closing) links.push(null);
        if (/^(?:img|image)$/u.test(tag.name) && !tag.closing) {
          const address = decodeAttribute(value('src') ?? value('href') ?? value('xlink:href') ?? '');
          const verdict = judge(address, allowed);
          if (verdict.kind !== 'own') {
            const words = asText(decodeAttribute(value('alt') ?? '').trim()) || (verdict.kind === 'other' ? verdict.site : siteName(address));
            if (verdict.kind === 'other') parts.push(words);
            else if (html) parts.push(keep(`<a href="${address.replace(/&/gu, '&amp;').replace(/"/gu, '&quot;')}">`), words, '</a>');
            else parts.push('[', words, keep(`](<${address.replace(/&/gu, '&amp;')}>)`));
            continue;
          }
        }
        const staying = tag.attributes.filter(({ name, value: written }) => {
          if (written === null) return true;
          const read = decodeAttribute(written).replace(/[\p{Cc}\s]+/gu, '');
          return !/\/[/\\]|\\/u.test(read) && !(name === 'style' ? /url|image/iu : /^[a-z][a-z0-9+.-]*:/iu).test(read);
        });
        parts.push(staying.length === tag.attributes.length ? raw
          : `<${tag.closing ? '/' : ''}${tag.name}${staying.map((attribute) => ` ${attribute.name}${attribute.value === null ? '' : `="${attribute.value.replace(/"/gu, '&quot;')}"`}`).join('')}>`);
        continue;
      }
    }
    if (char === '[' || (char === '!' && text[at + 1] === '[')) {
      FILE_MARKER_HERE.lastIndex = at;
      const file = FILE_MARKER_HERE.exec(text);
      if (file) {
        parts.push(judge(file[5]!, allowed).kind === 'own' ? keep(file[0]) : asText(file[2]!));
        at += file[0].length;
        continue;
      }
      brackets.push({ part: parts.length, at, picture: char === '!' });
      parts.push(char === '!' ? '![' : '[');
      at += char === '!' ? 2 : 1;
      continue;
    }
    if (char === ']') {
      const opener = brackets.pop();
      const target = opener && text[at + 1] === '(' ? readDestination(text, at + 2, false) : null;
      if (opener && target) {
        const verdict = judge(target.address, allowed);
        const site = verdict.kind === 'other' ? verdict.site : siteName(target.address);
        const empty = nothingSince(opener.part);
        if (verdict.kind === 'other') {
          parts[opener.part] = '';
          if (empty) parts.push(site);
        } else {
          // A picture is loaded as soon as the answer is shown, so another site's stays as a link.
          if (verdict.kind === 'page') parts[opener.part] = '[';
          if (verdict.kind === 'page' && empty) parts.push(site);
          parts.push(keep(verdict.kind === 'own' ? `](${target.written})`
            : `](${written(target.address, target.end)})`));
        }
        at = target.end;
        continue;
      }
      const label = opener ? text.slice(opener.at + (opener.picture ? 2 : 1), at) : '';
      if (opener && !opener.picture && text[at + 1] === ':' && label.trim() && !label.startsWith('^')
        && /^[\s>*+\-\d.)]*$/u.test(text.slice(text.lastIndexOf('\n', opener.at) + 1, opener.at))) {
        const definition = readDestination(text, at + 2, true);
        const verdict = definition && judge(definition.address, allowed);
        if (definition && verdict && (verdict.kind !== 'own' || /^[/#]|^https?:/iu.test(definition.address))) {
          if (verdict.kind === 'other') {
            parts.length = opener.part;
            lostLabels.set(labelKey(label), verdict.site);
          } else {
            // The label stays with the rest of the text: where this is no definition, it is read as text too.
            if (verdict.kind === 'page') pageLabels.add(labelKey(label));
            parts.push(verdict.kind === 'own' ? keep(`]: ${definition.written}`) : keep(`]: ${written(definition.address, definition.end)}`));
          }
          at = verdict.kind === 'other' ? definition.titleEnd : definition.end;
          continue;
        }
      }
      parts.push(']');
      at += 1;
      continue;
    }
    const plain = /^[^\\<![\]]+/u.exec(text.slice(at, at + 2_000))?.[0] ?? char;
    parts.push(plain);
    at += plain.length;
  }

  let out = parts.join('');
  if (lostLabels.size > 0 || pageLabels.size > 0) {
    out = out.replace(/(!?)\[((?:\\[\s\S]|[^[\]\\])*)\](?:\[((?:\\[\s\S]|[^[\]\\])*)\])?/gu, (whole, picture: string, words: string, label: string | undefined) => {
      const key = labelKey(label || words);
      const site = lostLabels.get(key);
      if (site !== undefined) return words.trim() ? words : site;
      return picture && pageLabels.has(key) ? whole.slice(1) : whole;
    });
  }
  out = bareAddresses(out, allowed, html);
  return out.replace(/\uE000(\d+)\uE001/gu, (_whole, index: string) => kept[Number(index)]!);
}

/** The text of an answer with every other address taken out of it. */
export function onlyKnownAddresses(text: string, allowed: AnswerAddresses): string {
  let current = text;
  // Taking one address out must not leave the pieces of another.
  for (let round = 0; round < 5; round += 1) {
    const next = once(current, allowed);
    if (next === current) return next;
    current = next;
  }
  return current.replace(/:\/\//gu, ': ').replace(/www\./giu, '');
}

/** The addresses in a text as a person wrote it, as `URL.href` gives them. */
export function addressesIn(text: string): string[] {
  const read = decodeMarkdown(text);
  return [...read.matchAll(ADDRESS)].flatMap((match) => [match[0], trimmed(match[0])]).flatMap((run) => {
    try {
      const url = new URL(withScheme(run));
      return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password ? [url.href] : [];
    } catch {
      return [];
    }
  });
}
