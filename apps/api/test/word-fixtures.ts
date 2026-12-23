// Made-up Word files for the import tests, with only the parts a test asks for.
import { randomBytes } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { strToU8, zipSync, type Zippable } from 'fflate';
import { crc32 } from './import-zip-fixtures.js';

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const NAMESPACES = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PICTURE_URI = 'http://schemas.openxmlformats.org/drawingml/2006/picture';

const paragraph = (text: string) => `<w:p><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`;
const drawing = (uri: string, inner: string) => `<w:p><w:r><w:drawing><wp:inline><a:graphic><a:graphicData uri="${uri}">${inner}</a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`;
const blip = (attribute: string) => drawing(PICTURE_URI, `<pic:pic><pic:blipFill><a:blip ${attribute}/></pic:blipFill></pic:pic>`);

export type WordFixture = {
  /** A first paragraph in Word's Heading 1. */
  heading?: string;
  paragraphs?: string[];
  /** Raw body XML after the paragraphs. */
  body?: string;
  pictures?: Uint8Array[];
  /** A picture that lives at this address instead of in the file. */
  linkedPicture?: string;
  comments?: number;
  charts?: number;
  equations?: number;
  header?: string;
  /** Other parts to add, or parts to replace. */
  parts?: Record<string, Uint8Array>;
};

export function wordFile(fixture: WordFixture = {}): Uint8Array {
  const pictures = fixture.pictures ?? [];
  const relationships = [
    ...pictures.map((_, i) => `<Relationship Id="rIdPic${i}" Type="${REL}/image" Target="media/image${i + 1}.png"/>`),
    ...(fixture.linkedPicture ? [`<Relationship Id="rIdLinked" Type="${REL}/image" Target="${fixture.linkedPicture}" TargetMode="External"/>`] : []),
    ...(fixture.heading ? [`<Relationship Id="rIdStyles" Type="${REL}/styles" Target="styles.xml"/>`] : []),
  ].join('');
  const body = [
    fixture.heading ? `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>${fixture.heading}</w:t></w:r></w:p>` : '',
    ...(fixture.paragraphs ?? []).map(paragraph),
    fixture.body ?? '',
    ...pictures.map((_, i) => blip(`r:embed="rIdPic${i}"`)),
    fixture.linkedPicture ? blip('r:link="rIdLinked"') : '',
    drawing('http://schemas.openxmlformats.org/drawingml/2006/chart', '').repeat(fixture.charts ?? 0),
    '<w:p><m:oMath><m:r><m:t>a+b</m:t></m:r></m:oMath></w:p>'.repeat(fixture.equations ?? 0),
  ].join('');
  const files: Zippable = {
    '[Content_Types].xml': strToU8(`${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`),
    '_rels/.rels': strToU8(`${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="word/document.xml"/></Relationships>`),
    'word/document.xml': strToU8(`${XML}<w:document ${NAMESPACES}><w:body>${body}<w:sectPr/></w:body></w:document>`),
    'word/_rels/document.xml.rels': strToU8(`${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relationships}</Relationships>`),
  };
  if (fixture.heading) {
    files['word/styles.xml'] = strToU8(`${XML}<w:styles ${NAMESPACES}><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style></w:styles>`);
  }
  pictures.forEach((bytes, i) => { files[`word/media/image${i + 1}.png`] = [bytes, { level: 0 }]; });
  if (fixture.comments) {
    files['word/comments.xml'] = strToU8(`${XML}<w:comments ${NAMESPACES}>${Array.from({ length: fixture.comments }, (_, i) => `<w:comment w:id="${i}">${paragraph('Remark')}</w:comment>`).join('')}</w:comments>`);
  }
  if (fixture.header) files['word/header1.xml'] = strToU8(`${XML}<w:hdr ${NAMESPACES}>${paragraph(fixture.header)}</w:hdr>`);
  return zipSync({ ...files, ...fixture.parts });
}

/** The first bytes of a Word file with a password, or of an old .doc. */
export const OLE_FILE = Uint8Array.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, ...new Array<number>(504).fill(0)]);

/** A real PNG of one colour. */
export const makePng = (width = 4, height = 4, grey = 0x80): Uint8Array => png(width, height, () => Buffer.alloc(width * 3, grey));

/** A real PNG of random dots, about width × height × 3 bytes long. */
export const noisyPng = (width: number, height: number): Uint8Array => png(width, height, () => randomBytes(width * 3));

function png(width: number, height: number, row: () => Buffer): Uint8Array {
  const chunk = (type: string, data: Buffer): Buffer => {
    const typed = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const checksum = Buffer.alloc(4);
    checksum.writeUInt32BE(crc32(typed));
    return Buffer.concat([length, typed, checksum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2], 8); // 8 bits a channel, RGB
  const rows = Array.from({ length: height }, () => Buffer.concat([Buffer.from([0]), row()]));
  return new Uint8Array(Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header), chunk('IDAT', deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0)),
  ]));
}
