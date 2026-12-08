// The PDFs for the PDF viewer evidence (#721), written with the corpus's own PDF writer
// (apps/web/test/fixtures/pdf-corpus/corpus.ts) so the evidence opens files made the way the
// tested corpus is. Run with tsx (it imports TypeScript); the browser script itself runs on
// plain node. Usage: tsx scripts/pdf-viewer-evidence-pdfs.mjs <output dir>
//   spring-launch-brief.pdf  four pages: text in two standard fonts, a table, a picture, a timeline
//   supplier-scan.pdf        the corpus case "an image with an unknown filter": the viewer shows
//                            "Part of this file may not show here" (counted warning 6)
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { CORPUS, makePdf } from '../apps/web/test/fixtures/pdf-corpus/corpus.ts';

const out = process.argv[2];
if (!out) throw new Error('usage: tsx scripts/pdf-viewer-evidence-pdfs.mjs <output dir>');
mkdirSync(out, { recursive: true });

const text = (font, size, x, y, s) => `BT /${font} ${size} Tf ${x} ${y} Td (${s}) Tj ET`;

function launchBrief() {
  return makePdf((w) => {
    const regular = w.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
    const bold = w.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
    // A 240x150 picture: a teal-to-amber gradient with a dark horizon band.
    const width = 240;
    const height = 150;
    const raw = Buffer.alloc(width * height * 3);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const at = (y * width + x) * 3;
        const band = y > 95 && y < 115;
        raw[at] = band ? 30 : Math.round(20 + (235 * x) / width);
        raw[at + 1] = band ? 34 : Math.round(150 - (40 * x) / width + (30 * y) / height);
        raw[at + 2] = band ? 44 : Math.round(140 - (110 * x) / width);
      }
    }
    const picture = w.stream(`/Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode`, zlib.deflateSync(raw));
    const resources = `<< /Font << /F1 ${regular} 0 R /F2 ${bold} 0 R >> /XObject << /Im1 ${picture} 0 R >> >>`;
    const header = (title, n) => [
      '0.09 0.42 0.45 rg 0 700 612 92 re f',
      `1 g ${text('F2', 30, 54, 738, title)}`,
      `${text('F1', 12, 54, 714, `Juniper Ridge Studio - spring launch brief - page ${n} of 4`)} 0 g`,
    ].join('\n');
    const pages = [
      [
        header('Spring launch brief', 1),
        text('F2', 16, 54, 650, 'Goal'),
        text('F1', 13, 54, 628, 'Open the Quarry Yard venue to 400 guests on Saturday 14 March.'),
        text('F2', 16, 54, 590, 'Owners'),
        text('F1', 13, 54, 568, 'Jordan Vale - venue and budget'),
        text('F1', 13, 54, 548, 'Riley Moss - invitations and signage'),
        text('F2', 16, 54, 510, 'What is in this brief'),
        text('F1', 13, 54, 488, 'Page 2: the venues compared'),
        text('F1', 13, 54, 468, 'Page 3: the moodboard'),
        text('F1', 13, 54, 448, 'Page 4: the timeline'),
        '0.93 0.95 0.96 rg 54 120 504 260 re f 0 g',
        text('F1', 12, 72, 350, 'Budget so far: 12,450 of 15,000 committed.'),
        '0.09 0.42 0.45 rg 72 300 300 24 re f 0.85 0.87 0.88 rg 372 300 114 24 re f 0 g',
      ].join('\n'),
      [
        header('Venues compared', 2),
        text('F2', 13, 54, 640, 'Venue'), text('F2', 13, 250, 640, 'Guests'), text('F2', 13, 360, 640, 'Deposit'), text('F2', 13, 470, 640, 'Chosen'),
        '0.4 G 1 w 54 630 m 558 630 l S',
        text('F1', 13, 54, 606, 'Larkspur Hall'), text('F1', 13, 250, 606, '250'), text('F1', 13, 360, 606, '3,100'), text('F1', 13, 470, 606, 'no'),
        '0.8 G 54 596 m 558 596 l S',
        text('F1', 13, 54, 572, 'Quarry Yard'), text('F1', 13, 250, 572, '400'), text('F1', 13, 360, 572, '4,200'), text('F1', 13, 470, 572, 'yes'),
        '54 562 m 558 562 l S',
        text('F1', 13, 54, 538, 'Millrace Barn'), text('F1', 13, 250, 538, '180'), text('F1', 13, 360, 538, '2,400'), text('F1', 13, 470, 538, 'no'),
        '0.2 0.6 0.35 rg 462 566 70 22 re f 0 g',
      ].join('\n'),
      [
        header('Moodboard', 3),
        'q 432 0 0 270 90 340 cm /Im1 Do Q',
        text('F1', 13, 90, 316, 'Evening light over Quarry Yard: teal walls, amber lamps.'),
      ].join('\n'),
      [
        header('Timeline', 4),
        ...[['Book the venue', 0.09, 0.42, 0.45, 0, 120], ['Send invitations', 0.85, 0.55, 0.15, 90, 150], ['Print signage', 0.55, 0.3, 0.6, 200, 110], ['Launch night', 0.8, 0.2, 0.25, 320, 40]]
          .map(([label, r, g, b, start, length], i) => `${r} ${g} ${b} rg ${200 + start} ${600 - i * 50} ${length} 26 re f 0 g ${text('F1', 13, 54, 608 - i * 50, label)}`),
        text('F1', 12, 200, 380, 'January        February        March'),
      ].join('\n'),
    ];
    return { pages: pages.map((content) => ({ width: 612, height: 792, resources, content })) };
  });
}

const notice = CORPUS.find((c) => c.name === 'an image with an unknown filter');
if (!notice || !notice.expect.notice) throw new Error('the corpus notice case moved');
writeFileSync(path.join(out, 'spring-launch-brief.pdf'), launchBrief());
writeFileSync(path.join(out, 'supplier-scan.pdf'), notice.pdf());
console.log(`PDF viewer evidence PDFs written to ${out}`);
