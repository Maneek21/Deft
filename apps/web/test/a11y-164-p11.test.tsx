import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import { TaskCardUnified, type UnifiedTask } from '../src/components/task-card-unified';
import { TabStrip } from '../src/components/tab-strip';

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
    const fill = token(block(css, selector), '--accent-fill');
    assert.ok(fill && /^#[0-9a-fA-F]{6}$/.test(fill), `${selector} defines --accent-fill as a colour: ${fill}`);
    assert.ok(contrast(fill, '#FFFFFF') >= 4.5, `${selector} --accent-fill ${fill} is ${contrast(fill, '#FFFFFF').toFixed(2)}:1 against white`);
  }
});

test('023: --primary-container and --accent keep their values (accent is used as text on dark surfaces)', () => {
  const css = read('app/globals.css');
  assert.equal(token(block(css, ':root'), '--primary-container'), '#9080FA');
  assert.equal(token(block(css, ':root'), '--accent'), 'var(--primary-container)');
  assert.equal(token(block(css, '.light'), '--primary-container'), '#7C6BF0');
});

test('023: the active pill (white text) fills with the new token', () => {
  const css = read('app/globals.css');
  const rule = css.slice(css.indexOf('.deft-pill[data-active="true"]'), css.indexOf('}', css.indexOf('.deft-pill[data-active="true"]')));
  assert.match(rule, /color:\s*#fff/);
  assert.match(rule, /background:\s*var\(--accent-fill\)/);
});

test('023: hovering the active pill keeps it opaque (the pill hover fades to 0.88)', () => {
  const css = read('app/globals.css');
  const at = css.indexOf('.deft-pill[data-active="true"]:hover');
  assert.ok(at >= 0, 'an active-pill hover rule exists');
  const rule = css.slice(at, css.indexOf('}', at));
  assert.match(rule, /\.deft-pill-active:hover/);
  assert.match(rule, /opacity:\s*1\s*;/);
});

const WHITE = new Set(['white', '#fff', '#ffffff', 'var(--on-primary-container)', 'var(--text-inverse)']);
// Also the fallback forms, var(--primary-container, var(--accent)) and
// var(--on-primary-container, #fff).
const isWhite = (v: string) => WHITE.has(v) || /^var\(--(on-primary-container|text-inverse)\s*,/.test(v);
const isPurple = (v: string) => /^var\(--(accent|primary-container)\s*(,.*)?\)$/.test(v);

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
    return [{ when: `${cond}?`, value: literal(expr.whenTrue) }, { when: `${cond}:`, value: literal(expr.whenFalse) }];
  }
  return [{ when: '*', value: literal(expr) }];
}

/** style objects (and their className) that put white text on the purple accent fill */
function whiteOnPurple(file: string): string[] {
  const text = fs.readFileSync(file, 'utf8');
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isObjectLiteralExpression(node)) {
      const prop = (name: string) => node.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && (p.name.getText(sf) === name || p.name.getText(sf) === `'${name}'`))?.initializer;
      const bg = branches(prop('background') ?? prop('backgroundColor'), sf);
      let fg = branches(prop('color'), sf);
      if (fg.length === 0) {
        // A style without a colour may get white text from its element's className.
        const attr = node.parent?.parent?.parent;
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
      for (const b of bg) {
        if (!b.value || !isPurple(b.value)) continue;
        const paired = fg.some((f) => f.value && isWhite(f.value) && (f.when === '*' || b.when === '*' || f.when === b.when));
        if (paired) found.push(`${path.relative(src, file)}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}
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
    "const ok1 = <b style={{ background: 'var(--accent-fill)', color: 'white' }} />;",
    "const ok4 = <b className=\"deft-pill\" data-active={sel} style={{ background: other ? 'var(--accent)' : 'transparent' }} />;",
    "const ok2 = <b style={{ background: on ? 'var(--accent)' : 'transparent', color: on ? 'var(--text)' : 'white' }} />;",
    "const ok3 = <b style={{ background: 'var(--accent)', color: 'var(--on-surface)' }} />;",
  ].join('\n'));
  try {
    assert.deepEqual(whiteOnPurple(file).map((site) => site.split(':').at(-1)), ['1', '2', '3', '4', '5', '6', '7']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- names

const TASK: UnifiedTask = { id: 't1', number: 12, title: 'Ship the launch notes', status: 'todo', priority: 'p2' };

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
  const html = renderToStaticMarkup(createElement(TabStrip, null, createElement('button', { type: 'button' }, 'One')));
  assert.doesNotMatch(html, /role="tablist"/);
  const tabs = renderToStaticMarkup(createElement(TabStrip, { role: 'tablist', 'aria-label': 'Views' }, createElement('button', { role: 'tab' }, 'One')));
  assert.match(tabs, /role="tablist"/);
});

test('023: the /tasks view switcher is a named group of pressed-state buttons', () => {
  const tasks = read('app/(app)/tasks/page.tsx');
  const strip = tasks.slice(tasks.indexOf('<TabStrip'), tasks.indexOf('</TabStrip>'));
  assert.match(strip, /role="group"/);
  assert.match(strip, /aria-label="Task view"/);
  assert.match(strip, /aria-pressed=\{view === option\.value\}/);
});
