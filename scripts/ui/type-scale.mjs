#!/usr/bin/env node
// Puts the text sizes of the named files on Deft's type scale.
//
//   node scripts/ui/type-scale.mjs [--write] <file…>
//
// Reads sizes written as a Tailwind utility (text-[12.5px], text-[0.8125rem], with any variant before it), a `fontSize`
// in a style object, or a `font-size` in CSS, and keeps the unit it finds. Without --write it only prints. It never
// changes a size of 18px or over (a page, place or document title has its own class in globals.css) or one chosen by an
// expression: those are listed for a person to decide.
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const ROUND = new Map([[11.5, 12], [12.5, 13], [13.5, 14], [15, 14], [17, 16]]);
const NUMBER = String.raw`(?<value>\d*\.?\d+)`;
const SIZES = [
  new RegExp(String.raw`(?<before>\btext-\[)${NUMBER}(?<unit>px|rem)(?=\])`, 'g'),
  new RegExp(String.raw`(?<before>\bfontSize\s*:\s*['"])${NUMBER}(?<unit>px|rem)(?=['"])`, 'g'),
  new RegExp(String.raw`(?<before>\bfontSize\s*:\s*)${NUMBER}(?<unit>)(?=\s*(?:[,;}\r\n]|$))`, 'g'),
  new RegExp(String.raw`(?<before>\bfont-size\s*:\s*)${NUMBER}(?<unit>px|rem)\b`, 'g'),
];
/** A fontSize that is not one literal but has a number in it, such as `small ? 10 : 15`. */
const EXPRESSION = /\bfontSize\s*:([^,;}\r\n]*)/g;
const LITERAL = /^\s*(['"]?)\d*\.?\d+(?:px|rem)?\1\s*$/;

/** The size on the scale for `px`; null when a person has to decide. */
export function onScale(px) {
  if (px >= 18) return null;
  if (px < 11) return 11;
  return ROUND.get(px) ?? px;
}

/** `text` with its sizes on the scale, and a line for each change and each size to decide. */
export function rescale(text) {
  const notes = [];
  const edits = [];
  for (const pattern of SIZES) for (const match of text.matchAll(pattern)) {
    const { before, value, unit } = match.groups;
    const px = Math.round(Number(value) * (unit === 'rem' ? 16 : 1) * 100) / 100;
    const next = onScale(px);
    // What closes the size, so a note shows the whole of it.
    const close = /[\]'"]/.exec(text[match.index + match[0].length] ?? '')?.[0] ?? '';
    if (next === px) continue;
    if (next === null) { notes.push({ at: match.index, note: `${match[0]}${close}  (${px}px) for a person to decide` }); continue; }
    const to = `${before}${unit === 'rem' ? next / 16 : next}${unit}`;
    edits.push({ at: match.index, end: match.index + match[0].length, to });
    notes.push({ at: match.index, note: `${match[0]}${close} → ${to}${close}` });
  }
  for (const match of text.matchAll(EXPRESSION)) if (/\d/.test(match[1]) && !LITERAL.test(match[1])) notes.push({ at: match.index, note: `${match[0].trim()}  (an expression) for a person to decide` });
  let out = text;
  for (const { at, end, to } of edits.sort((a, b) => b.at - a.at)) out = out.slice(0, at) + to + out.slice(end);
  return { text: out, notes: notes.sort((a, b) => a.at - b.at).map(({ at, note }) => ({ line: text.slice(0, at).split('\n').length, note })) };
}

function main(args) {
  const write = args.includes('--write');
  const files = args.filter((arg) => arg !== '--write');
  if (files.length === 0 || files.some((file) => file.startsWith('--'))) {
    console.error('usage: node scripts/ui/type-scale.mjs [--write] <file…>');
    return 2;
  }
  for (const file of files) {
    const before = readFileSync(file, 'utf8');
    const { text, notes } = rescale(before);
    for (const { line, note } of notes) console.log(`${file}:${line}  ${note}`);
    if (write && text !== before) writeFileSync(file, text);
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2));
