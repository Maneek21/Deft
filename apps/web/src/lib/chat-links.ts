import { decodeHtmlEntitiesOnce } from '@deft/shared/rich-text';

/** Link only supported schemes and local paths; never protocol-relative URLs. */
export function isSafeChatHref(href: string): boolean {
  return !/[\\\u0000-\u0020]/.test(href) && (/^\/(?!\/)/.test(href) || /^(https?:\/\/|mailto:)/i.test(href));
}

const escapeHtml = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function formatChatInline(text: string, resolveHref?: (href: string) => string | null): string {
  const protectedParts: string[] = [];
  const protect = (html: string) => { protectedParts.push(html); return `\u0000${protectedParts.length - 1}\u0000`; };
  const escaped = escapeHtml(text).replace(/`([^`]+)`|\[([^\]]+)\]\(([^)]+)\)/g, (match, code, label, escapedHref) => {
    if (code !== undefined) return protect(`<code>${code}</code>`);
    const originalHref = decodeHtmlEntitiesOnce(escapedHref);
    const href = resolveHref ? resolveHref(originalHref) : originalHref;
    if (href === null) return protect(label);
    if (!isSafeChatHref(href)) return protect(match);
    return protect(`<a href="${escapeHtml(href)}"${href.startsWith('/') ? '' : ' target="_blank" rel="noopener noreferrer"'} class="underline" style="color:var(--accent)">${label}</a>`);
  });
  return escaped.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>').replace(/\*([^*]+)\*/g, '<em>$1</em>').replace(/~~([^~]+)~~/g, '<del>$1</del>')
    .replace(/\u0000(\d+)\u0000/g, (_match, index) => protectedParts[Number(index)]!);
}

/** Avoid rewriting identifiers inside an existing link, URL attribute or code. */
export function linkifyChatTaskReferences(html: string): string {
  return html.split(/(<a\b[^>]*>[\s\S]*?<\/a>|<pre\b[^>]*>[\s\S]*?<\/pre>|<code\b[^>]*>[\s\S]*?<\/code>|<[^>]+>)/gi)
    .map((part) => part.startsWith('<') ? part : part.replace(/\b([A-Z][A-Z0-9]{1,5}-\d+)\b/g, '<a href="/tasks?task=$1" style="color:var(--primary);font-family:var(--font-mono)">$1</a>')).join('');
}

const TAG_OPEN = /<(\/?)([a-z][a-z0-9-]*)(?=[\s>/]|$)/iy;

/** Find the closing `>` of an HTML tag after its name, respecting quotes only after `=`. */
function findTagEnd(html: string, from: number): number {
  let quote = '', expectVal = false;
  for (let i = from; i < html.length; i += 1) {
    const ch = html[i]!;
    if (quote) { if (ch === quote) quote = ''; continue; }
    if (ch === '>') return i;
    if (expectVal) {
      if (ch === '"' || ch === "'") { quote = ch; expectVal = false; }
      else if (!/\s/.test(ch)) expectVal = false;
    } else if (ch === '=') expectVal = true;
  }
  return -1;
}

/** Rewrite text segments outside `<pre>`/`<code>` blocks and HTML tags without decoding entities first. */
function replaceOutsideCode(html: string, replace: (segment: string) => string): string {
  let out = '', last = 0, pos = 0, depth = 0;
  const emit = (end: number) => {
    if (end > last) out += depth === 0 ? replace(html.slice(last, end)) : html.slice(last, end);
  };
  while (pos < html.length) {
    const idx = html.indexOf('<', pos);
    if (idx === -1) break;
    TAG_OPEN.lastIndex = idx;
    const tag = TAG_OPEN.exec(html);
    if (!tag) { pos = idx + 1; continue; }
    const end = findTagEnd(html, idx + tag[0].length);
    if (end === -1) { emit(idx); return out + html.slice(idx); }
    emit(idx);
    out += html.slice(idx, end + 1);
    const name = tag[2]!.toLowerCase();
    if (name === 'pre' || name === 'code') depth = tag[1] ? Math.max(0, depth - 1) : depth + 1;
    last = pos = end + 1;
  }
  emit(html.length);
  return out;
}

export function decorateSpaceChatHtml(text: string, broadcasts = true, doc = typeof document === 'undefined' ? undefined : document): string {
  if (!doc) return '';
  // Process mentions within HTML outside <pre>/<code>: replace <@id|name> with styled spans.
  const chip =
    '<span data-mention-name="" class="px-1 py-0.5 rounded text-[13px] font-medium" ' +
    'style="background:var(--accent-subtle);color:var(--accent)">@$2</span>';
  const processed = replaceOutsideCode(text, (segment) =>
    segment
      .replace(/&lt;@((?:(?!&gt;|&lt;)[^|<>])+)\|((?:(?!&gt;|&lt;)[^<>])+)&gt;/g, chip)
      .replace(/<@([^|]+)\|([^>]+)>/g, chip),
  );
  // A project's prefix is two to six capitals and digits; digits alone are a number or a date.
  const tokens = broadcasts ? /#((?=\d*[A-Z])[A-Z0-9]{2,6}-\d+)|@(here|all|channel)\b/g : /#((?=\d*[A-Z])[A-Z0-9]{2,6}-\d+)/g;
  if (processed.search(tokens) === -1) return processed;
  // Work in an inert document. The caller sanitizes the result before display.
  const inert = doc.implementation.createHTMLDocument('');
  inert.body.innerHTML = processed;
  const walker = inert.createTreeWalker(inert.body, 4 /* SHOW_TEXT */);
  const nodes: Node[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const node of nodes) {
    if (node.parentElement?.closest('a, code, pre')) continue;
    const value = node.nodeValue ?? '';
    const parts = inert.createDocumentFragment();
    let offset = 0;
    for (const match of value.matchAll(tokens)) {
      parts.appendChild(inert.createTextNode(value.slice(offset, match.index)));
      const task = match[1];
      const chip = inert.createElement(task ? 'a' : 'span');
      if (task) {
        chip.setAttribute('href', '/tasks?task=' + task);
        chip.className = 'inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[12px] font-medium';
        chip.setAttribute('style', 'background:var(--accent-subtle);color:var(--accent);text-decoration:none');
      } else {
        chip.setAttribute('style', 'background:var(--accent-subtle);color:var(--accent);font-weight:600;padding:1px 4px;border-radius:3px');
      }
      chip.textContent = task ?? match[0];
      parts.appendChild(chip);
      offset = match.index! + match[0].length;
    }
    if (!offset) continue;
    parts.appendChild(inert.createTextNode(value.slice(offset)));
    node.parentNode?.replaceChild(parts, node);
  }
  return inert.body.innerHTML;
}
