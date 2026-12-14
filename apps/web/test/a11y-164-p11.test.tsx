import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createElement, type ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { TaskCardUnified, type UnifiedTask } from '../src/components/task-card-unified';
import { TabStrip } from '../src/components/tab-strip';

type TabStripProps = ComponentProps<typeof TabStrip>;

// 164 P11 (NEONFULL-023): the axe WCAG 2.1 AA findings on the five core
// pages (/chat, /tasks, /knowledge, /inbox, /settings): unnamed controls,
// tablists without tabs, and white text on the purple accent (3.2:1 dark,
// 4.0:1 light).

const src = path.resolve(import.meta.dirname, '../src');
const read = (rel: string) => fs.readFileSync(path.join(src, rel), 'utf8');

// ------------------------------------------------------------- contrast

function luminance(hex: string): number {
  const h = hex.replace('#', '');
  const channels = [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}
function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}
function block(css: string, selector: string): string {
  const start = css.search(new RegExp(`^${selector.replace('.', '\\.')}\\s*\\{`, 'm'));
  assert.ok(start >= 0, `${selector} block in globals.css`);
  return css.slice(start, css.indexOf('\n}', start));
}
function token(body: string, name: string): string | undefined {
  return new RegExp(`${name}:\\s*([^;]+);`).exec(body)?.[1].trim();
}

test('023: a fill token for white-text buttons clears 4.5:1 against white in both themes', () => {
  const css = read('app/globals.css');
  for (const selector of [':root', '.light']) {
    // Since 170 the fill is the highlight a person picked; ui-tests/highlight.test.ts measures all six.
    assert.equal(token(block(css, ':root'), '--accent-fill'), 'var(--hl-fill)');
    const fill = token(block(css, selector), '--hl-fill');
    assert.ok(fill && /^#[0-9a-fA-F]{6}$/.test(fill), `${selector} defines --hl-fill as a colour: ${fill}`);
    assert.ok(contrast(fill, '#FFFFFF') >= 4.5, `${selector} --accent-fill ${fill} is ${contrast(fill, '#FFFFFF').toFixed(2)}:1 against white`);
  }
});

test('023: --accent is a text colour that reads on the main panel in both themes, never the fill', () => {
  const css = read('app/globals.css');
  assert.equal(token(block(css, ':root'), '--accent'), 'var(--hl-text)');
  assert.equal(token(block(css, ':root'), '--primary-container'), 'var(--hl-ring)');
  for (const selector of [':root', '.light']) {
    const text = token(block(css, selector), '--hl-text')!;
    const panel = token(block(css, selector), '--surface')!;
    assert.ok(contrast(text, panel) >= 4.5, `${selector} --hl-text ${text} is ${contrast(text, panel).toFixed(2)}:1 on ${panel}`);
  }
});

test('023: the active pill (white text) fills with the new token', () => {
  const css = read('app/globals.css');
  const rule = css.slice(css.indexOf('.deft-pill[data-active="true"]'), css.indexOf('}', css.indexOf('.deft-pill[data-active="true"]')));
  assert.match(rule, /color:\s*#fff/);
  assert.match(rule, /background:\s*var\(--accent-fill\)/);
});

test('023: no pill fades on hover (a filled pill would drop below 4.5:1)', () => {
  const css = read('app/globals.css');
  const rules = [...css.matchAll(/([^{}]*\.deft-pill[^{}]*:hover[^{}]*)\{([^}]*)\}/g)];
  assert.ok(rules.length > 0, 'a pill hover rule exists');
  for (const [, selector, body] of rules) {
    const opacity = /opacity:\s*([\d.]+)/.exec(body);
    assert.ok(!opacity || Number(opacity[1]) >= 1, `${selector.trim()} fades to ${opacity?.[1]}`);
  }
});

const WHITE = new Set(['white', '#fff', '#ffffff', 'var(--on-primary-container)', 'var(--text-inverse)']);
// Also the fallback forms, var(--primary-container, var(--accent)) and
// var(--on-primary-container, #fff).
const isWhite = (v: string) => WHITE.has(v) || /^var\(--(on-primary-container|text-inverse)\s*,/.test(v);
// Custom properties in globals.css that alias the purple, like
// --avatar-bg: var(--primary-container), count as the purple too.
const aliases = [...read('app/globals.css').matchAll(/(--[\w-]+):\s*var\(--(?:accent|primary-container|hl-text|hl-ring)\)\s*;/g)].map((m) => m[1]);
const PURPLE_NAMES = ['accent', 'primary-container', ...aliases.map((a) => a.slice(2))].join('|');
const isPurple = (v: string) => new RegExp(`^var\\(--(${PURPLE_NAMES})\\s*(,.*)?\\)$`).test(v);
const isFill = (v: string) => isPurple(v) || /^var\(--accent-fill\s*(,.*)?\)$/.test(v);

function literal(node: ts.Expression | undefined): string | undefined {
  if (node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))) return node.text.toLowerCase();
  return undefined;
}
// The values an expression may take, keyed by the branch of its condition.
function branches(node: ts.Expression | undefined, sf: ts.SourceFile): Array<{ when: string; value: string | undefined }> {
  if (!node) return [];
  let expr = node;
  while (ts.isParenthesizedExpression(expr)) expr = expr.expression;
  if (ts.isConditionalExpression(expr)) {
    const cond = expr.condition.getText(sf);
    return [
      ...branches(expr.whenTrue, sf).map((b) => ({ when: `${cond}?`, value: b.value })),
      ...branches(expr.whenFalse, sf).map((b) => ({ when: `${cond}:`, value: b.value })),
    ];
  }
  // team.color || 'var(--accent)': either side may be the value.
  if (ts.isBinaryExpression(expr) && (expr.operatorToken.kind === ts.SyntaxKind.BarBarToken || expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)) {
    return [...branches(expr.left, sf), ...branches(expr.right, sf)];
  }
  return [{ when: '*', value: literal(expr) }];
}
// Two branches never apply together only when they are the two sides of one condition.
const exclusive = (a: string, b: string) => a !== '*' && b !== '*' && a !== b && a.slice(0, -1) === b.slice(0, -1);

/**
 * purple: style objects (and their className) that put white text on the
 * purple accent fill. fading: white-text fills that fade on hover, which
 * lets the page show through and drops the contrast below 4.5:1.
 */
function scan(file: string): { purple: string[]; fading: string[] } {
  const text = fs.readFileSync(file, 'utf8');
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: string[] = [];
  const fading: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isObjectLiteralExpression(node)) {
      const prop = (name: string) => node.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && (p.name.getText(sf) === name || p.name.getText(sf) === `'${name}'`))?.initializer;
      const bg = branches(prop('background') ?? prop('backgroundColor'), sf);
      let fg = branches(prop('color'), sf);
      const attr = node.parent?.parent?.parent;
      if (fg.length === 0) {
        // A style without a colour may get white text from its element's className.
        if (attr && ts.isJsxAttributes(attr)) {
          const cls = attr.properties.find((p) => ts.isJsxAttribute(p) && p.name.getText(sf) === 'className');
          const classText = cls ? cls.getText(sf) : '';
          // .deft-pill-active, and a .deft-pill while data-active, set white text (globals.css).
          if (/\btext-white\b|\bdeft-pill-active\b/.test(classText)) fg = [{ when: '*', value: 'white' }];
          else if (/\bdeft-pill\b/.test(classText)) {
            const active = attr.properties.find((p) => ts.isJsxAttribute(p) && p.name.getText(sf) === 'data-active');
            const expr = active && ts.isJsxAttribute(active) && active.initializer && ts.isJsxExpression(active.initializer) ? active.initializer.expression : undefined;
            if (expr) fg = [{ when: `${expr.getText(sf)}?`, value: 'white' }];
          }
        }
      }
      const site = `${path.relative(src, file)}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}`;
      const white = (b: { when: string }) => fg.some((f) => f.value && isWhite(f.value) && !exclusive(f.when, b.when));
      if (bg.some((b) => b.value && isPurple(b.value) && white(b))) found.push(site);
      // A computed fill (background: color) is unknown, so it counts too.
      const whiteFills = bg.filter((b) => (!b.value || isFill(b.value)) && white(b));
      if (whiteFills.length > 0 && attr && ts.isJsxAttributes(attr)) {
        const attrText = (attrs: ts.JsxAttributes, name: string) => {
          const a = attrs.properties.find((p) => ts.isJsxAttribute(p) && p.name.getText(sf) === name);
          return a ? a.getText(sf) : '';
        };
        // Opacity below 1, on the element or any element around it, at rest
        // or on (group) hover, lets the page show through the fill. Dimming
        // that comes with pointer-events-none marks an inactive interface,
        // which WCAG 1.4.3 exempts.
        const fades = (attrs: ts.JsxAttributes) => {
          const cls = attrText(attrs, 'className');
          if (/\bpointer-events-none\b/.test(cls)) return false;
          const partial = [...cls.matchAll(/(?<![\w:-])(?:(?:group-)?hover:)?opacity-(\d+)\b/g)].some((m) => Number(m[1]) > 0 && Number(m[1]) < 100);
          return partial || /opacity/.test(attrText(attrs, 'onMouseEnter'));
        };
        let faded = fades(attr);
        for (let up: ts.Node | undefined = attr.parent.parent; up && !faded; up = up.parent) {
          if (ts.isJsxElement(up) && up.openingElement.attributes !== attr) faded = fades(up.openingElement.attributes);
        }
        if (faded) fading.push(site);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { purple: found, fading };
}
const whiteOnPurple = (file: string) => scan(file).purple;
function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.tsx$/.test(entry.name) && !/\.test\.tsx$/.test(entry.name) ? [full] : [];
  });
}

test('023: no element puts white text on the purple accent fill (it uses --accent-fill)', () => {
  const sites = sourceFiles(src).flatMap(whiteOnPurple);
  assert.deepEqual(sites, [], `white text on var(--accent) / var(--primary-container):\n${sites.join('\n')}`);
});

test('023: the white-on-purple scan catches the shapes it is meant to', () => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(process.env.RUNNER_TEMP ?? process.env.TEMP ?? '/tmp'), 'p11-'));
  const file = path.join(dir, 'probe.tsx');
  fs.writeFileSync(file, [
    "const a = <b style={{ background: 'var(--accent)', color: 'white' }} />;",
    "const b = <b style={{ background: on ? 'var(--accent)' : 'transparent', color: on ? '#fff' : 'var(--muted)' }} />;",
    "const c = <b className=\"px-2 text-white\" style={{ background: 'var(--primary-container)' }} />;",
    "const d = <b style={{ background: 'var(--primary-container, var(--accent))', color: '#fff' }} />;",
    "const e = { background: 'var(--primary-container)', color: 'var(--on-primary-container, #fff)' };",
    "const f = <b className=\"deft-pill deft-pill-active\" style={{ background: 'var(--accent)' }} />;",
    "const g = <b className=\"deft-pill\" data-active={sel} style={{ background: sel ? 'var(--accent)' : 'transparent' }} />;",
    // Different conditions may both hold, so these count.
    "const h = <b className=\"deft-pill\" data-active={sel} style={{ background: other ? 'var(--accent)' : 'transparent' }} />;",
    "const i = <b style={{ background: x ? 'var(--accent)' : 'none', color: y ? 'white' : 'var(--text)' }} />;",
    "const j = <b className=\"text-white\" style={{ background: team.color || 'var(--accent)' }} />;",
    "const k = <b style={{ background: a ? (b ? 'var(--accent)' : 'none') : 'none', color: '#fff' }} />;",
    "const ok1 = <b style={{ background: 'var(--accent-fill)', color: 'white' }} />;",
    "const ok2 = <b style={{ background: on ? 'var(--accent)' : 'transparent', color: on ? 'var(--text)' : 'white' }} />;",
    "const ok3 = <b style={{ background: 'var(--accent)', color: 'var(--on-surface)' }} />;",
    "const ok4 = <b className=\"text-white\" style={{ background: team.color ?? 'var(--accent-fill)' }} />;",
  ].join('\n'));
  try {
    assert.deepEqual(whiteOnPurple(file).map((site) => site.split(':').at(-1)), ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('023: purple aliases in globals.css count as the purple (--avatar-bg was one)', () => {
  // Every alias of the purple is either --accent itself or reaches the scan.
  assert.deepEqual([...aliases].sort(), ['--accent', '--input-focus', '--primary', '--primary-container'], 'every alias of the highlight text or ring colour is known');
  assert.ok(isPurple('var(--accent)') && !isPurple('var(--accent-fill)'));
});

test('023: no white-text fill fades on hover (the page would show through)', () => {
  const sites = sourceFiles(src).flatMap((file) => scan(file).fading);
  assert.deepEqual(sites, [], `white-text fills with a hover fade:\n${sites.join('\n')}`);
});

test('023: the hover-fade scan catches the shapes it is meant to', () => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(process.env.RUNNER_TEMP ?? process.env.TEMP ?? '/tmp'), 'p11-'));
  const file = path.join(dir, 'probe.tsx');
  fs.writeFileSync(file, [
    "const a = <b className=\"hover:opacity-80\" style={{ background: 'var(--accent-fill)', color: 'white' }} />;",
    "const b = <b className=\"deft-pill deft-pill-active\" style={{ background: 'var(--accent-fill)' }} onMouseEnter={(e) => (e.currentTarget.style.opacity = '0.9')} />;",
    "const c = <b className=\"hover:opacity-90\" style={{ background: v === k ? 'var(--accent-fill)' : 'none', color: v === k ? 'white' : 'var(--text)' }} />;",
    "const d = <a className=\"flex hover:opacity-80\"><i /><b className=\"text-white\" style={{ background: 'var(--accent-fill)' }} /></a>;",
    "const e = <a className=\"opacity-60\"><b style={{ background: 'var(--accent-fill)', color: 'white' }} /></a>;",
    "const f = <b className=\"text-white hover:opacity-80\" style={{ background: color }} />;",
    "const ok1 = <b className=\"hover:brightness-90\" style={{ background: 'var(--accent-fill)', color: 'white' }} />;",
    "const ok2 = <b className=\"hover:opacity-80\" style={{ background: 'var(--surface)', color: 'var(--text)' }} />;",
    "const ok3 = <b className=\"disabled:opacity-40 hover:opacity-100\" style={{ background: 'var(--accent-fill)', color: 'white' }} />;",
    "const ok4 = <a className={busy ? 'opacity-40 pointer-events-none' : ''}><b style={{ background: 'var(--accent-fill)', color: 'white' }} /></a>;",
  ].join('\n'));
  try {
    assert.deepEqual(scan(file).fading.map((site) => site.split(':').at(-1)), ['1', '2', '3', '4', '5', '6']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- names

const TASK: UnifiedTask = { id: 't1', number: 12, title: 'Ship the launch notes', status: 'todo', priority: 'p2', project_prefix: 'ABC' };

test('023: a board task card names its actions button and its drag handle', () => {
  const html = renderToStaticMarkup(createElement(TaskCardUnified, { task: TASK, projectPrefix: 'ABC', onDuplicate: () => {}, onDelete: () => {} }));
  const buttons = [...html.matchAll(/<button\b[^>]*>/g)].map((m) => m[0]);
  for (const button of buttons) assert.match(button, /aria-label="[^"]+"/, `every button is named: ${button}`);
  // A disclosure: the popup is a short list of buttons, not an arrow-key menu.
  assert.ok(buttons.some((b) => /aria-label="Task actions"/.test(b) && /aria-expanded="false"/.test(b)), 'the actions button says whether it is open');
  const handles = [...html.matchAll(/<div\b[^>]*role="button"[^>]*>/g)].map((m) => m[0]);
  assert.ok(handles.length >= 1, 'the drag handle is rendered');
  for (const handle of handles) assert.match(handle, /aria-label="[^"]+"/, `the drag handle is named: ${handle}`);
});

function jsxElements(rel: string, tag: string): Array<{ line: number; attrs: Set<string> }> {
  const sf = ts.createSourceFile(rel, read(rel), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const out: Array<{ line: number; attrs: Set<string> }> = [];
  const visit = (node: ts.Node) => {
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && node.tagName.getText(sf) === tag) {
      out.push({
        line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
        attrs: new Set(node.attributes.properties.filter(ts.isJsxAttribute).map((a) => a.name.getText(sf))),
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

test('023: every select on the Knowledge page has an accessible name', () => {
  const selects = jsxElements('app/(app)/knowledge/page.tsx', 'select');
  assert.ok(selects.length >= 3);
  for (const select of selects) {
    assert.ok(select.attrs.has('aria-label') || select.attrs.has('aria-labelledby'), `knowledge/page.tsx:${select.line} select is named`);
  }
});

/** Icon-only buttons (nothing a screen reader would read) with no aria-label, aria-labelledby or title. */
function unnamedIconButtons(file: string): { checked: number; unnamed: string[] } {
  const sf = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  // An expression renders text unless it only picks between elements
  // ({busy ? <Loader /> : <Check />}, {open && <X />}) or renders nothing.
  const exprHasText = (expr: ts.Expression | undefined): boolean => {
    if (!expr) return false;
    if (ts.isParenthesizedExpression(expr)) return exprHasText(expr.expression);
    if (ts.isJsxElement(expr) || ts.isJsxSelfClosingElement(expr) || ts.isJsxFragment(expr)) return hasText(expr);
    if (ts.isConditionalExpression(expr)) return exprHasText(expr.whenTrue) || exprHasText(expr.whenFalse);
    if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) return exprHasText(expr.right);
    if (expr.kind === ts.SyntaxKind.NullKeyword || expr.kind === ts.SyntaxKind.FalseKeyword) return false;
    return true;
  };
  // Attribute values (size={16}) are not read, so they are skipped.
  const hasText = (node: ts.Node): boolean => {
    if (ts.isJsxAttributes(node)) return false;
    if (ts.isJsxText(node)) return node.text.trim() !== '';
    if (ts.isJsxExpression(node)) return exprHasText(node.expression);
    return node.getChildren(sf).some(hasText);
  };
  const unnamed: string[] = [];
  let checked = 0;
  const visit = (node: ts.Node) => {
    if (ts.isJsxElement(node) && node.openingElement.tagName.getText(sf) === 'button' && !node.children.some(hasText)) {
      checked += 1;
      const names = node.openingElement.attributes.properties.map((p) => (ts.isJsxAttribute(p) ? p.name.getText(sf) : ''));
      if (!names.includes('aria-label') && !names.includes('aria-labelledby') && !names.includes('title')) {
        unnamed.push(`${path.relative(src, file)}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { checked, unnamed };
}

const CORE_FILES = [
  'app/(app)/chat/page.tsx', 'components/space-chat.tsx',
  'app/(app)/tasks/page.tsx', 'components/task-card-unified.tsx',
  'app/(app)/knowledge/page.tsx',
  'app/(app)/inbox/page.tsx',
  'app/(app)/settings/page.tsx', 'app/(app)/settings/layout.tsx',
].map((rel) => path.join(src, rel));

test('023: every icon-only button on the five core pages has an accessible name', () => {
  const results = CORE_FILES.map(unnamedIconButtons);
  assert.ok(results.reduce((n, r) => n + r.checked, 0) >= 10, 'the pages have icon-only buttons to check');
  const unnamed = results.flatMap((r) => r.unnamed);
  assert.deepEqual(unnamed, [], `unnamed icon-only buttons:\n${unnamed.join('\n')}`);
});

/**
 * input, textarea and select elements with no accessible name. Accepted, as
 * axe accepts them: aria-label, aria-labelledby, title, placeholder, an id
 * that a label's htmlFor names, or a wrapping <label>.
 */
function unnamedFields(file: string): { checked: number; unnamed: string[] } {
  const sf = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const fors = new Set<string>();
  const fields: Array<{ node: ts.JsxOpeningLikeElement; attrs: Map<string, string> }> = [];
  const visit = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText(sf);
      const attrs = new Map(node.attributes.properties.filter(ts.isJsxAttribute)
        .map((p) => [p.name.getText(sf), p.initializer ? p.initializer.getText(sf) : 'true']));
      if (tag === 'label' && attrs.has('htmlFor')) fors.add(attrs.get('htmlFor')!);
      // type="hidden" and display:none (className hidden) fields are not in the accessibility tree.
      const notShown = attrs.get('type') === '"hidden"' || /(?<![\w:-])hidden\b/.test(attrs.get('className') ?? '');
      if (['input', 'textarea', 'select'].includes(tag) && !notShown) fields.push({ node, attrs });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  const insideLabel = (node: ts.Node) => {
    for (let up = node.parent; up; up = up.parent) {
      if (ts.isJsxElement(up) && up.openingElement.tagName.getText(sf) === 'label') return true;
    }
    return false;
  };
  const unnamed = fields.filter(({ node, attrs }) =>
    !['aria-label', 'aria-labelledby', 'title', 'placeholder'].some((a) => attrs.has(a))
    && !(attrs.has('id') && fors.has(attrs.get('id')!))
    && !insideLabel(node))
    .map(({ node }) => `${path.relative(src, file)}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}`);
  return { checked: fields.length, unnamed };
}

test('023: every form field on the five core pages has an accessible name', () => {
  const results = CORE_FILES.map(unnamedFields);
  assert.ok(results.reduce((n, r) => n + r.checked, 0) >= 10, 'the pages have fields to check');
  const unnamed = results.flatMap((r) => r.unnamed);
  assert.deepEqual(unnamed, [], `unnamed form fields:\n${unnamed.join('\n')}`);
});

test('023: the form field check catches the shapes it is meant to', () => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(process.env.RUNNER_TEMP ?? process.env.TEMP ?? '/tmp'), 'p11-'));
  const file = path.join(dir, 'probe.tsx');
  fs.writeFileSync(file, [
    'const a = <input type="range" value={v} />;',
    'const b = <div><span>Confidence</span><input value={t} /></div>;',
    'const c = <textarea id="x" />;',
    'const ok1 = <input aria-label="Title" />;',
    'const ok2 = <label>Tags <input value={t} /></label>;',
    'const ok3 = <><label htmlFor="conf">Confidence</label><input id="conf" type="range" /></>;',
    'const ok4 = <input placeholder="Search" />;',
    'const ok5 = <input type="hidden" value={t} />;',
    'const ok6 = <input type="file" className="hidden" />;',
    'const d = <input type="file" className="md:hidden w-full" />;',
  ].join('\n'));
  try {
    assert.deepEqual(unnamedFields(file).unnamed.map((site) => site.split(':').at(-1)), ['1', '2', '3', '10']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** Text in translucent white (rgba(255,255,255,a<1)) inside an element filled with the purple or --accent-fill. */
function translucentWhiteOnFill(file: string): string[] {
  const sf = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const styleOf = (attrs: ts.JsxAttributes) => {
    const style = attrs.properties.find((p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText(sf) === 'style');
    const expr = style?.initializer && ts.isJsxExpression(style.initializer) ? style.initializer.expression : undefined;
    return expr && ts.isObjectLiteralExpression(expr) ? expr : undefined;
  };
  const prop = (obj: ts.ObjectLiteralExpression, name: string) =>
    obj.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && p.name.getText(sf) === name)?.initializer;
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isJsxAttributes(node)) {
      const style = styleOf(node);
      const translucent = style && branches(prop(style, 'color'), sf).some((b) => {
        const m = b.value && /^rgba\(\s*255\s*,\s*255\s*,\s*255\s*,\s*([\d.]+)\s*\)$/.exec(b.value);
        return m && Number(m[1]) < 1;
      });
      if (translucent) {
        for (let up: ts.Node | undefined = node.parent.parent; up; up = up.parent) {
          if (!ts.isJsxElement(up) || up.openingElement.attributes === node) continue;
          const outer = styleOf(up.openingElement.attributes);
          const bg = outer && branches(prop(outer, 'background') ?? prop(outer, 'backgroundColor'), sf);
          if (bg && bg.some((b) => b.value && isFill(b.value))) {
            found.push(`${path.relative(src, file)}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}`);
            break;
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

test('023: no translucent white text sits on a purple fill', () => {
  const sites = sourceFiles(src).flatMap(translucentWhiteOnFill);
  assert.deepEqual(sites, [], `translucent white on a fill:\n${sites.join('\n')}`);
});

test('023: the translucent-white check catches the shapes it is meant to', () => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(process.env.RUNNER_TEMP ?? process.env.TEMP ?? '/tmp'), 'p11-'));
  const file = path.join(dir, 'probe.tsx');
  fs.writeFileSync(file, [
    "const a = <b style={{ background: on ? 'var(--accent-fill)' : 'none' }}><i style={{ color: on ? 'rgba(255,255,255,0.7)' : 'var(--outline)' }}>1</i></b>;",
    "const ok1 = <b style={{ background: 'var(--accent-fill)' }}><i style={{ color: '#fff' }}>1</i></b>;",
    "const ok2 = <b style={{ background: 'var(--surface)' }}><i style={{ color: 'rgba(255,255,255,0.7)' }}>1</i></b>;",
  ].join('\n'));
  try {
    assert.deepEqual(translucentWhiteOnFill(file).map((site) => site.split(':').at(-1)), ['1']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('023: the icon-only button check catches the shapes it is meant to', () => {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(process.env.RUNNER_TEMP ?? process.env.TEMP ?? '/tmp'), 'p11-'));
  const file = path.join(dir, 'probe.tsx');
  fs.writeFileSync(file, [
    'const a = <button onClick={close}><X size={16} /></button>;',
    'const b = <button>{saving ? <Loader /> : <Check size={14} />}</button>;',
    'const c = <button>{open && <X />}</button>;',
    'const ok1 = <button aria-label="Close"><X /></button>;',
    'const ok2 = <button><X /> Close</button>;',
    'const ok3 = <button>{label}</button>;',
    'const ok4 = <button title="More"><MoreHorizontal /></button>;',
  ].join('\n'));
  try {
    const { unnamed } = unnamedIconButtons(file);
    assert.deepEqual(unnamed.map((site) => site.split(':').at(-1)), ['1', '2', '3']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('023: every TipTap editor (role textbox) has an accessible name', () => {
  const missing: string[] = [];
  let editors = 0;
  for (const file of sourceFiles(src)) {
    const text = fs.readFileSync(file, 'utf8');
    if (!text.includes('useEditor(')) continue;
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && node.expression.getText(sf) === 'useEditor') {
        editors += 1;
        const options = node.arguments[0];
        const props = options && ts.isObjectLiteralExpression(options) ? options.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && p.name.getText(sf) === 'editorProps') : undefined;
        if (!props || !/['"]?aria-label['"]?\s*:/.test(props.getText(sf))) {
          missing.push(`${path.relative(src, file)}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}`);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  assert.ok(editors >= 5);
  assert.deepEqual(missing, [], `editors without aria-label:\n${missing.join('\n')}`);
});

test('023: TabStrip is not a tablist unless its caller makes it one', () => {
  // Children go as arguments (react/no-children-prop); the cast says they fill the children prop.
  const html = renderToStaticMarkup(createElement(TabStrip, {} as TabStripProps, createElement('button', { type: 'button' }, 'One')));
  assert.doesNotMatch(html, /role="tablist"/);
  const tabs = renderToStaticMarkup(createElement(TabStrip, { role: 'tablist', 'aria-label': 'Views' } as TabStripProps, createElement('button', { role: 'tab' }, 'One')));
  assert.match(tabs, /role="tablist"/);
});

test('023: the /tasks view switcher is a named group of pressed-state buttons', () => {
  const tasks = read('app/(app)/tasks/page.tsx');
  const strip = tasks.slice(tasks.indexOf('<TabStrip'), tasks.indexOf('</TabStrip>'));
  assert.match(strip, /role="group"/);
  assert.match(strip, /aria-label="Task view"/);
  // The pills live in components/documents/task-view-pills.tsx (#711): each is a pressed-state button, and
  // task-view-pills.test.tsx checks that exactly one is pressed, Docs included.
  assert.match(strip, /<TaskViewPills\b/);
  const pills = read('components/documents/task-view-pills.tsx');
  const buttons = pills.match(/<button\b/g) ?? [];
  assert.ok(buttons.length >= 2);
  assert.equal((pills.match(/aria-pressed=\{/g) ?? []).length, buttons.length);
});
