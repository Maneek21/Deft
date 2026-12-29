import type { JSONContent } from '@tiptap/core';
import { DOMParser, DOMSerializer } from '@tiptap/pm/model';
import {
  Window,
  type DocumentFragment as HappyDocumentFragment,
  type Element as HappyElement,
  type HTMLTemplateElement as HappyTemplateElement,
} from 'happy-dom';
import { embedsAsLinks, plainJson } from './convert';
import { getDocumentSchema } from './extensions';

/** Elements removed (with everything inside them) before HTML is read, and counted. */
const UNSAFE_ELEMENTS = 'script, style, iframe, object, embed, form, input, link, meta';
/** Additional elements stripped on untrusted external imports (HTML, Markdown HTML blocks, .docx). */
const IMPORT_EXTRA_UNSAFE_ELEMENTS = 'svg, math, base, noscript, applet, audio, video, source, track, canvas, textarea, select, button, fieldset, marquee, bgsound';
const IMPORT_UNSAFE_ELEMENTS = `${UNSAFE_ELEMENTS}, ${IMPORT_EXTRA_UNSAFE_ELEMENTS}`;
const URL_ATTRS = ['href', 'src', 'action', 'formaction', 'xlink:href', 'poster', 'background'] as const;
const UNSAFE_URL_PROTOCOL = /^\s*(?:javascript|vbscript|data|file|blob)\s*:/i;
/**
 * The one exception to counting an `input`: the checkbox TipTap writes in
 * every task item it renders. It is removed (the task item's
 * `data-checked` carries the state) but is not counted as dropped, or every
 * saved task list would read as unsafe content. A handler on it still counts.
 */
const TASK_ITEM_CHECKBOX = 'li[data-type="taskItem"] > label > input[type="checkbox"]';

/**
 * A happy-dom window for untrusted HTML, to be closed after use: it runs no
 * script, loads no script, stylesheet, image or frame, cannot navigate, and
 * refuses every request it would make anyway. These are happy-dom 21's
 * setting names; JavaScript evaluation and CSS, image and iframe loading are
 * off by default there, and are set off here so a default can't change it.
 */
export function openLockedHtmlWindow(): { window: Window; close: () => void } {
  const window = new Window({
    settings: {
      enableJavaScriptEvaluation: false,
      disableJavaScriptFileLoading: true,
      enableCSSFileLoading: false,
      enableImageFileLoading: false,
      enableIframePageLoading: false,
      disableComputedStyleRendering: true,
      navigation: {
        disableMainFrameNavigation: true,
        disableChildFrameNavigation: true,
        disableChildPageNavigation: true,
        disableFallbackToSetURL: true,
      },
      fetch: {
        interceptor: {
          beforeAsyncRequest: async ({ window: requester }) => new requester.Response(null, { status: 403 }),
          beforeSyncRequest: ({ request, window: requester }) => ({
            status: 403,
            statusText: 'Forbidden',
            ok: false,
            url: request.url,
            redirected: false,
            headers: new requester.Headers(),
            body: null,
          }),
        },
      },
    },
  });
  return {
    window,
    close: () => {
      // Nothing was loaded, so there is nothing to wait for; a failure here must not become an unhandled rejection.
      window.happyDOM.abort().catch(() => undefined);
      window.happyDOM.close().catch(() => undefined);
    },
  };
}

type SharedWindow = { opened: ReturnType<typeof openLockedHtmlWindow> | null };
/** The window that the calls inside one `inOneWindow` have together. */
let shared: SharedWindow | null = null;

/**
 * Runs `work` with one window for every piece of HTML it reads or writes,
 * opened when the first one needs it: a window is freed only once the call
 * that runs is over.
 */
export function inOneWindow<T>(work: () => T): T {
  if (shared) return work();
  const own: SharedWindow = { opened: null };
  shared = own;
  try {
    return work();
  } finally {
    shared = null;
    own.opened?.close();
  }
}

function withWindow<T>(use: (window: Window) => T): T {
  return inOneWindow(() => use((shared!.opened ??= openLockedHtmlWindow()).window));
}

/**
 * Every element under `root`, including (at any depth) the ones inside a
 * `<template>`'s content fragment, which `querySelectorAll` does not reach.
 */
function allElements(root: HappyElement | HappyDocumentFragment): HappyElement[] {
  return Array.from(root.querySelectorAll('*')).flatMap(element => element.tagName === 'TEMPLATE'
    ? [element, ...allElements((element as HappyTemplateElement).content)]
    : [element]);
}

/**
 * Removes unsafe elements and `on*` attributes from `body`; returns how many
 * were removed. Everything is counted over the whole input (template
 * contents included) before anything is removed, so a handler inside a
 * removed element still counts.
 */
function stripUnsafe(body: HappyElement, unsafeSelector = UNSAFE_ELEMENTS, stripUnsafeUrls = false): number {
  const elements = allElements(body);
  let dropped = 0;
  for (const element of elements) {
    for (const name of element.getAttributeNames()) {
      const lower = name.toLowerCase();
      if (lower.startsWith('on')) {
        element.removeAttribute(name);
        dropped += 1;
        continue;
      }
      if (stripUnsafeUrls && (URL_ATTRS as readonly string[]).includes(lower)) {
        const rawVal = element.getAttribute(name) ?? '';
        const compact = rawVal.replace(/[\u0000-\u0020\u007f]+/g, '');
        if (UNSAFE_URL_PROTOCOL.test(compact)) {
          element.removeAttribute(name);
          dropped += 1;
        }
      }
    }
  }
  const unsafe = elements.filter(element => element.matches(unsafeSelector));
  for (const element of unsafe) {
    if (!element.matches(TASK_ITEM_CHECKBOX)) dropped += 1;
  }
  for (const element of unsafe) element.remove();
  return dropped;
}

/**
 * What the document schema makes of a page's body. The HTML a document's
 * editor copies marks an embed; here, from anywhere, it is the plain link it
 * holds: only a person in the editor makes an embed.
 */
function readBody(body: HappyElement): JSONContent {
  for (const element of Array.from(body.querySelectorAll('[data-deft-embed]'))) element.removeAttribute('data-deft-embed');
  return embedsAsLinks(plainJson(DOMParser.fromSchema(getDocumentSchema()).parse(body as unknown as globalThis.Node)));
}

/**
 * Reads untrusted HTML (a note, a paste, an import, an HTML block in
 * Markdown) into a document. The HTML is parsed once, in the locked-down
 * window above; scripts, styles, frames, embeds, forms and inline event
 * handlers are dropped and counted in `dropped`; then ProseMirror's own
 * parser reads what is left against the document schema, leaving out
 * anything the schema has no place for.
 */
export function htmlToJson(html: string): { json: JSONContent; dropped: number } {
  return withWindow(window => {
    const page = new window.DOMParser().parseFromString(`<!DOCTYPE html><html><body>${html}</body></html>`, 'text/html');
    const dropped = stripUnsafe(page.body);
    return { json: readBody(page.body), dropped };
  });
}

/**
 * Parses untrusted HTML for external import (standalone `.html` files, `.docx`
 * converter output, or Markdown HTML blocks):
 * - Parses full HTML documents directly (without double-wrapping `<body>`, so
 *   `<title>` never leaks into body text) and extracts `<title>` separately.
 * - Strips the expanded unsafe element list (`svg`, `math`, `noscript`, etc.),
 *   all `on*` event handlers, `<template>` fragments, and `javascript:` /
 *   `vbscript:` / `data:` / `file:` / `blob:` URL attributes.
 */
export function parseHtmlInWindowForImport(
  window: Window,
  html: string,
): { json: JSONContent; dropped: number; title: string | null } {
  const isFullDoc = /^\s*(?:<!doctype\s+html|<html[\s>])/i.test(html);
  const markup = isFullDoc ? html : `<!DOCTYPE html><html><body>${html}</body></html>`;
  const page = new window.DOMParser().parseFromString(markup, 'text/html');
  const rawTitle = isFullDoc ? page.querySelector('head > title, title')?.textContent?.trim() ?? null : null;
  const title = rawTitle ? rawTitle.replace(/\s+/g, ' ').slice(0, 500) : null;
  // Remove <template> elements after counting anything unsafe inside them.
  let dropped = stripUnsafe(page.body, IMPORT_UNSAFE_ELEMENTS, true);
  for (const tpl of Array.from(page.body.querySelectorAll('template'))) {
    tpl.remove();
    dropped += 1;
  }
  return { json: readBody(page.body), dropped, title };
}

/**
 * `window`: from openLockedHtmlWindow, to read many files in one window; without it the file gets its own. Each parse
 * makes a document of its own in the window, so no file sees another's.
 */
export function htmlToJsonForImport(html: string, window?: Window): { json: JSONContent; dropped: number; title: string | null } {
  return window ? parseHtmlInWindowForImport(window, html) : withWindow(own => parseHtmlInWindowForImport(own, html));
}

/** Runs `use` with a single locked-down happy-dom Window (used by Markdown import to avoid per-block Window allocation). */
export function withLockedHtmlWindow<T>(use: (window: Window) => T): T {
  return withWindow(use);
}

/** The HTML of a node: a whole node's outer HTML, or a `doc`'s content. Used for Markdown HTML blocks. An embed is its plain link. */
export function jsonToHtml(json: JSONContent): string {
  const schema = getDocumentSchema();
  const node = schema.nodeFromJSON(embedsAsLinks(json));
  return withWindow(window => {
    const document = window.document as unknown as Document;
    const serializer = DOMSerializer.fromSchema(schema);
    if (node.type === schema.topNodeType) {
      const wrap = document.createElement('div');
      serializer.serializeFragment(node.content, { document }, wrap);
      return wrap.innerHTML;
    }
    return (serializer.serializeNode(node, { document }) as HTMLElement).outerHTML;
  });
}
