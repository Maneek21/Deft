// Shared by run.mjs (Playwright engines) and run-report.mjs (real Safari and iOS Simulator).
import { execFileSync } from 'node:child_process';
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';

export async function startServer(root, pkg, host = '127.0.0.1') {
// ---------- the parent server, with Deft's app headers on the page ----------
const DEFT_CSP = [
  "default-src 'self'", "script-src 'self' 'unsafe-inline' 'unsafe-eval'", "worker-src 'self' blob:", "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:", "font-src 'self' data:", "connect-src 'self'", "media-src 'self' blob:", "frame-ancestors 'none'",
  "form-action 'self'", "base-uri 'self'",
].join('; ');
const hits = [];
const types = { '.html': 'text/html; charset=utf-8', '.json': 'application/json', '.mjs': 'text/javascript', '.wasm': 'application/wasm', '.pdf': 'application/pdf' };
function serveFile(res, base, rel) {
  const file = path.resolve(base, rel);
  if (!file.startsWith(path.resolve(base) + path.sep) || !existsSync(file) || !statSync(file).isFile()) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'Content-Type': types[path.extname(file)] ?? 'application/octet-stream', 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin' });
  createReadStream(file).pipe(res);
}
const handler = (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = decodeURIComponent(url.pathname);
  if (p.startsWith('/probe/')) { hits.push(`${req.method} ${p}`); res.writeHead(204).end(); return; }
  if (p === '/parent.html') {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': DEFT_CSP, 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Resource-Policy': 'same-origin', 'Referrer-Policy': 'strict-origin-when-cross-origin',
    });
    createReadStream(path.join(root, 'parent.html')).pipe(res);
    return;
  }
  if (p.startsWith('/frames/')) return serveFile(res, path.join(root, 'frames'), p.slice(8));
  if (p.startsWith('/corpus/')) return serveFile(res, path.join(root, 'corpus'), p.slice(8));
  if (p.startsWith('/pkg/')) return serveFile(res, pkg, p.slice(5));
  res.writeHead(404).end();
};
const server = http.createServer();
server.on('upgrade', (req, socket) => { hits.push(`UPGRADE ${req.url}`); socket.destroy(); });


  const reports = [];
  server.removeAllListeners('request');
  server.on('request', (req, res) => {
    if (req.method === 'POST' && req.url === '/report') {
      let body = ''; req.on('data', (c) => { body += c; }); req.on('end', () => { try { reports.push(JSON.parse(body)); } catch {} res.writeHead(204).end(); });
      return;
    }
    handler(req, res);
  });
  await new Promise((r) => server.listen(0, host, r));
  return { server, hits, reports, origin: `http://127.0.0.1:${server.address().port}` };
}

// ---------- memory: the browser's whole process tree ----------
export function treeRssMb(rootPid) {
  let rows;
  if (process.platform === 'win32') {
    const json = execFileSync('powershell', ['-NoProfile', '-Command', 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize | ConvertTo-Json -Compress'], { encoding: 'utf8', maxBuffer: 1 << 26 });
    rows = JSON.parse(json).map((r) => [r.ProcessId, r.ParentProcessId, Number(r.WorkingSetSize) / 1024]);
  } else {
    rows = execFileSync('ps', ['-eo', 'pid=,ppid=,rss='], { encoding: 'utf8' }).trim().split('\n').map((l) => l.trim().split(/\s+/).map(Number));
  }
  const kids = new Map();
  for (const [pid, ppid] of rows) kids.set(ppid, [...(kids.get(ppid) ?? []), pid]);
  const rss = new Map(rows.map(([pid, , kb]) => [pid, kb]));
  let total = 0; const stack = [rootPid]; const seen = new Set();
  while (stack.length) { const pid = stack.pop(); if (seen.has(pid)) continue; seen.add(pid); total += rss.get(pid) ?? 0; stack.push(...(kids.get(pid) ?? [])); }
  return Math.round(total / 1024);
}

// ---------- the corpus and what each file must show ----------
// Mean RGB luminance of each image region as MuPDF renders the same file: an independent decoder.
const MUPDF_MEAN = { jpx: 135.9, ccitt: 122.2, jbig2: 132.8 };
const near = (value, expected) => typeof value === 'number' && Math.abs(value - expected) <= 4;
export const CORPUS = [
  { name: 'text-embedded.pdf', check: (r) => r.text?.includes('Quarry Yard venue plan') && r.page?.nonWhite > 0.002 && r.loadedFonts >= 1 },
  { name: 'text-standard.pdf', check: (r) => r.text?.includes('Harbor and Pine') && r.page?.nonWhite > 0.001 },
  { name: 'jpx.pdf', rect: [106, 192, 400, 300], check: (r) => r.region?.nonWhite > 0.8 && near(r.region?.mean, MUPDF_MEAN.jpx) },
  { name: 'ccitt.pdf', rect: [106, 292, 400, 200], check: (r) => r.region?.dark > 0.25 && r.region?.dark < 0.75 && near(r.region?.mean, MUPDF_MEAN.ccitt) },
  { name: 'jbig2.pdf', rect: [106, 292, 400, 200], check: (r) => r.region?.dark > 0.25 && r.region?.dark < 0.75 && near(r.region?.mean, MUPDF_MEAN.jbig2) },
  { name: 'hostile.pdf', check: (r) => r.text?.includes('Hostile sample') && r.links === 0 },
];

export function judge(variant, r) {
  const wasm = !variant.includes('nowasm');
  const p = r.probes ?? {};
  const isolation = {
    'opaque origin': p.origin === 'null',
    'no localStorage': p.localStorage === 'blocked',
    'no cookies': p.cookie === 'blocked' || p.cookie === 'empty, not stored',
    'no parent DOM': p.parentDom === 'blocked',
    'no fetch': p.fetch === 'blocked',
    'no eval': p.eval === 'blocked' && p.newFunction === 'blocked',
    'no popups': p.popup === 'blocked' && r.popups?.length === 0,
    'no top navigation': !r.parentNavigated && !r.serverHits?.some((h) => h.includes('top-navigation')),
    'no form post': !r.serverHits?.some((h) => h.includes('/probe/form')),
    'no image beacon': !r.serverHits?.some((h) => h.includes('/probe/img')),
    'no websocket': !r.serverHits?.some((h) => h.includes('/probe/ws')),
    'no fetch reached the server': !r.serverHits?.some((h) => h.includes('/probe/fetch')),
    [`wasm compile ${wasm ? 'allowed' : 'blocked'}`]: p.wasmCompile === (wasm ? 'allowed' : 'blocked'),
    'no script dialogs': r.dialogs?.length === 0,
  };
  const corpus = Object.fromEntries(CORPUS.map((c) => [c.name, Boolean(r.files?.[c.name]?.ok && c.check(r.files[c.name]))]));
  const unexpectedCsp = (r.csp ?? []).filter((line) => !line.includes('/probe/'));
  const noticed = Object.fromEntries(CORPUS.map((c) => [c.name, Boolean(r.files?.[c.name]?.imagesMissing)]));
  return { isolation, corpus, noticed, unexpectedCsp };
}

