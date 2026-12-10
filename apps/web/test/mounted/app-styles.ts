import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const web = fileURLToPath(new URL('../..', import.meta.url));
const require = createRequire(path.join(web, 'package.json'));
const postcss = require('postcss');
const tailwind = require('@tailwindcss/postcss');

export async function appStyles(sources: string[]): Promise<string> {
  const globals = await readFile(path.join(web, 'src/app/globals.css'), 'utf8');
  const directives = [...new Set([...sources, 'src/components/controls', 'src/components/overlay-primitives.tsx'])]
    .map(source => `@source "${path.resolve(web, source).replace(/\\/g, '/')}";`).join('\n');
  const css = await postcss([tailwind({ base: web })]).process(
    globals.replace('@import "tailwindcss";', `@import "tailwindcss" source(none);\n${directives}`),
    { from: path.join(web, 'src/app/globals.css') },
  );
  return css.css;
}

export function appHtml({ theme, css }: { theme: 'dark' | 'light'; css: string }): string {
  return `<!doctype html><html class="${theme}"><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}\nbody{margin:0}</style></head><body><div id="root"></div></body></html>`;
}
