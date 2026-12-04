'use client';

import { useMemo } from 'react';
import { encode } from 'uqr';

/** Light modules scanners need around the code, in modules (the standard asks for 4). */
const QUIET_ZONE = 4;

/**
 * One SVG path for the dark modules: each run of dark modules in a row is one
 * rectangle, so the path stays short.
 */
function darkModulesPath(rows: boolean[][]): string {
  const parts: string[] = [];
  rows.forEach((row, y) => {
    let x = 0;
    while (x < row.length) {
      if (!row[x]) {
        x += 1;
        continue;
      }
      const startX = x;
      while (x < row.length && row[x]) x += 1;
      const run = x - startX;
      parts.push(`M${startX} ${y}h${run}v1h-${run}z`);
    }
  });
  return parts.join('');
}

/**
 * A QR code drawn here, in the browser, as inline SVG. The text never leaves
 * the page: no image URL, no web service. Dark modules on a white square with
 * a 4-module quiet zone, whatever the theme, so phone cameras can read it.
 */
export function QrCode({ value, label, size = 192 }: { value: string; label: string; size?: number }) {
  const qr = useMemo(() => (value ? encode(value, { ecc: 'M', border: QUIET_ZONE }) : null), [value]);
  if (!qr) return null;
  return (
    <svg role="img" aria-label={label} width={size} height={size} viewBox={`0 0 ${qr.size} ${qr.size}`}
      shapeRendering="crispEdges" xmlns="http://www.w3.org/2000/svg" style={{ display: 'block' }}>
      <rect width={qr.size} height={qr.size} fill="#FFFFFF" />
      <path d={darkModulesPath(qr.data)} fill="#000000" />
    </svg>
  );
}
