import { deflateSync, inflateSync } from 'node:zlib';
import { PdfDocument } from './pdf-document.js';
import { encodeWinAnsi } from './pdf-fonts.js';
import { decodeImage, ImageFormatError } from './pdf-images.js';

// ── Helpers ─────────────────────────────────────────────────────────────────

const newDoc = () =>
  new PdfDocument({ size: 'A4', margins: { top: 48, left: 48, right: 48, bottom: 92 } });

/** Every object's body by number, with stream data inflated when it is FlateDecode. */
function objects(pdf: Buffer): Map<number, { dictionary: string; stream?: Buffer }> {
  const text = pdf.toString('latin1');
  const found = new Map<number, { dictionary: string; stream?: Buffer }>();
  for (const match of text.matchAll(/(\d+) 0 obj\n/g)) {
    const start = match.index + match[0].length;
    const end = text.indexOf('\nendobj', start);
    const body = text.slice(start, end);
    const streamAt = body.indexOf('\nstream\n');
    if (streamAt === -1) {
      found.set(Number(match[1]), { dictionary: body });
      continue;
    }
    const dictionary = body.slice(0, streamAt);
    const raw = pdf.subarray(start + streamAt + 8, start + body.lastIndexOf('\nendstream'));
    const stream = dictionary.includes('/FlateDecode') ? inflateSync(raw) : raw;
    found.set(Number(match[1]), { dictionary, stream });
  }
  return found;
}

/** The text a page's content stream writes, one entry per Tj (hex decoded). */
function shownText(pdf: Buffer): string[] {
  return [...objects(pdf).values()]
    .filter((o) => o.stream && !o.dictionary.includes('/Image'))
    .flatMap((o) =>
      [...o.stream!.toString('latin1').matchAll(/<([0-9a-f]*)> Tj/g)].map((m) =>
        Buffer.from(m[1]!, 'hex').toString('latin1'),
      ),
    );
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function chunk(type: string, data: Buffer): Buffer {
  const typed = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  let crc = 0xffffffff;
  for (const byte of typed) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const sum = Buffer.alloc(4);
  sum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return Buffer.concat([length, typed, sum]);
}

interface PngSpec {
  width: number;
  height: number;
  colorType: number;
  bitDepth?: number;
  /** One row of unfiltered bytes per scanline (filter byte added here, type 0). */
  rows: number[][];
  interlaced?: boolean;
  palette?: number[];
  transparency?: number[];
  /** Override the compressed data (corrupt input tests). */
  idat?: Buffer;
}

function png(spec: PngSpec): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(spec.width, 0);
  header.writeUInt32BE(spec.height, 4);
  header[8] = spec.bitDepth ?? 8;
  header[9] = spec.colorType;
  header[12] = spec.interlaced ? 1 : 0;
  const raw = Buffer.from(spec.rows.flatMap((row) => [0, ...row]));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    ...(spec.palette ? [chunk('PLTE', Buffer.from(spec.palette))] : []),
    ...(spec.transparency ? [chunk('tRNS', Buffer.from(spec.transparency))] : []),
    chunk('IDAT', spec.idat ?? deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const inflated = (data: Buffer) => [...inflateSync(data)];

// ── Document structure ──────────────────────────────────────────────────────

describe('PdfDocument', () => {
  it('writes a file whose cross-reference table points at every object', () => {
    const doc = newDoc();
    doc.font('Helvetica').fontSize(10).text('Hello', 48, 48);
    doc.addPage().text('Second page');
    const pdf = doc.end();
    const text = pdf.toString('latin1');

    expect(text.startsWith('%PDF-1.7\n')).toBe(true);
    expect(text.endsWith('%%EOF\n')).toBe(true);
    const startxref = Number(/startxref\n(\d+)\n%%EOF/.exec(text)![1]);
    expect(text.slice(startxref, startxref + 4)).toBe('xref');

    const entries = text.slice(startxref).split('\n').slice(3);
    const count = objects(pdf).size;
    for (let ref = 1; ref <= count; ref++) {
      const offset = Number(entries[ref - 1]!.slice(0, 10));
      expect(text.slice(offset, offset + `${ref} 0 obj`.length)).toBe(`${ref} 0 obj`);
    }
    expect(text).toMatch(new RegExp(`/Size ${count + 1} `));
    expect(text.match(/\/Type \/Page\b/g)).toHaveLength(2);
  });

  it('writes text as hex strings, so no character can break out of the content stream', () => {
    const doc = newDoc();
    doc.text('a) Tj (b\\c', 48, 48, { width: 400 });
    const pdf = doc.end();
    expect(shownText(pdf)).toEqual(['a) Tj (b\\c']);
  });

  it('stores the document information as UTF-16 text strings', () => {
    const doc = new PdfDocument({
      size: 'LETTER',
      margins: { top: 10, left: 10, right: 10, bottom: 10 },
      info: { Title: 'ደረሰኝ (receipt)', Author: 'Nib' },
    });
    const info = doc.end().toString('latin1');
    const title = Buffer.from('ደረሰኝ (receipt)', 'utf16le').swap16().toString('hex');
    expect(info).toContain(`/Title <feff${title}>`);
    expect(info).toContain('/MediaBox [0 0 612 792]');
  });

  it('lets the caller return to an earlier page', () => {
    const doc = newDoc();
    doc.addPage();
    doc.switchToPage(0).text('Page 1 of 2', 48, 48);
    expect(doc.bufferedPageRange()).toEqual({ start: 0, count: 2 });
    expect(() => doc.switchToPage(2)).toThrow(RangeError);
  });
});

// ── Text layout (the same line breaks and heights as pdfkit) ────────────────

describe('PdfDocument text layout', () => {
  const at10 = () => newDoc().font('Helvetica').fontSize(10);
  const LINE = 11.56; // pdfkit: Helvetica at 10 pt, (718 + 231 + 207) / 1000 × 10

  it('measures lines as pdfkit does', () => {
    const doc = at10();
    expect(doc.heightOfString('', { width: 200 })).toBe(0);
    expect(doc.heightOfString('x', { width: 200 })).toBeCloseTo(LINE, 5);
    expect(doc.heightOfString('x', { width: 200, lineGap: 2 })).toBeCloseTo(LINE + 2, 5);
    expect(doc.heightOfString('a\n\nb', { width: 200 })).toBeCloseTo(LINE * 3, 5);
    const sentence =
      'Service 1 with a description long enough to wrap onto a second line in the item column';
    expect(doc.heightOfString(sentence, { width: 100 })).toBeCloseTo(LINE * 5, 5);
    // A word wider than the line is broken between characters; hyphens are break points.
    expect(doc.heightOfString('Supercalifragilisticexpialidocious', { width: 50 })).toBeCloseTo(
      LINE * 3,
      5,
    );
    expect(doc.heightOfString('well-known-hyphenated-words', { width: 60 })).toBeCloseTo(
      LINE * 3,
      5,
    );
  });

  it('moves the cursor below the text and continues on a new page at the bottom margin', () => {
    const doc = at10();
    doc.text('one\ntwo', 48, 100, { width: 200 });
    expect(doc.y).toBeCloseTo(100 + LINE * 2, 5);
    doc.text('x', 60, 841.89 - 92 - 5, { width: 200 });
    expect(doc.bufferedPageRange().count).toBe(2);
    expect(doc.x).toBe(60);
    expect(doc.y).toBeCloseTo(48 + LINE, 5);
  });

  it('keeps a lineBreak:false text on one line and ends it in an ellipsis when too wide', () => {
    const doc = at10();
    doc.text('QUANTITY ORDERED HERE', 48, 48, { width: 60, lineBreak: false, ellipsis: true });
    const [shown] = shownText(doc.end());
    expect(shown!.endsWith('\x85')).toBe(true); // "…" in WinAnsiEncoding
    expect(shown!.length).toBeLessThan('QUANTITY ORDERED HERE'.length);
  });

  it('writes only the lines that fit a height, the last one ending in an ellipsis', () => {
    const doc = newDoc().font('Helvetica').fontSize(7.5);
    doc.text('word '.repeat(200), 48, 700, { width: 200, height: 28, ellipsis: true });
    const shown = shownText(doc.end());
    expect(shown).toHaveLength(3);
    expect(shown[2]!.endsWith('\x85')).toBe(true);
    expect(doc.bufferedPageRange().count).toBe(1);
  });

  it('aligns right against the end of the width', () => {
    const doc = at10();
    doc.text('abc', 100, 48, { width: 200, align: 'right' });
    // "abc" is (556 + 556 + 500) / 1000 × 10 = 16.12 pt wide: 100 + 200 − 16.12.
    expect(shownContent(doc)).toContain('1 0 0 1 283.88 ');
  });
});

describe('encodeWinAnsi', () => {
  it('maps text to WinAnsiEncoding with readable fallbacks', () => {
    expect([...encodeWinAnsi('A€—é')]).toEqual([0x41, 0x80, 0x97, 0xe9]);
    expect([...encodeWinAnsi('ā\tő')]).toEqual([0x61, 0x20, 0x6f]); // unaccented letters
    expect([...encodeWinAnsi('ሰ😀')]).toEqual([0x3f, 0x3f]); // no glyph in the standard fonts
  });
});

// ── Images ──────────────────────────────────────────────────────────────────

describe('decodeImage', () => {
  it('writes an RGBA PNG as RGB with a soft mask', () => {
    const image = decodeImage(
      png({ width: 2, height: 1, colorType: 6, rows: [[255, 0, 0, 255, 0, 0, 255, 0]] }),
    );
    expect(image.image.dictionary['ColorSpace']).toBe('/DeviceRGB');
    expect(inflated(image.image.data)).toEqual([255, 0, 0, 0, 0, 255]);
    expect(inflated(image.mask!.data)).toEqual([255, 0]);
  });

  it('leaves out the mask when every pixel is opaque', () => {
    const image = decodeImage(png({ width: 1, height: 1, colorType: 6, rows: [[1, 2, 3, 255]] }));
    expect(image.mask).toBeUndefined();
  });

  it('decodes palette images with tRNS transparency at sub-byte depths', () => {
    const image = decodeImage(
      png({
        width: 4,
        height: 1,
        colorType: 3,
        bitDepth: 2,
        palette: [0, 0, 0, 255, 255, 255, 255, 0, 0],
        transparency: [0],
        rows: [[0b00011000]], // indices 0, 1, 2, 0
      }),
    );
    expect(image.image.dictionary['ColorSpace']).toBe(
      '[/Indexed /DeviceRGB 2 <000000ffffffff0000>]',
    );
    expect(inflated(image.image.data)).toEqual([0, 1, 2, 0]);
    expect(inflated(image.mask!.data)).toEqual([0, 255, 255, 0]);
  });

  it('undoes every PNG filter type', () => {
    // 3×1 grey: raw row 10, 20, 30 written with filter 1 (Sub) → 10, 10, 10.
    const subFiltered = Buffer.from([1, 10, 10, 10]);
    const image = decodeImage(
      png({ width: 3, height: 1, colorType: 0, rows: [], idat: deflateSync(subFiltered) }),
    );
    expect(inflated(image.image.data)).toEqual([10, 20, 30]);

    // 1×3 grey with Up, Average and Paeth rows.
    const rows = Buffer.from([0, 50, 2, 10, 3, 5, 4, 1]);
    const vertical = decodeImage(
      png({ width: 1, height: 4, colorType: 0, rows: [], idat: deflateSync(rows) }),
    );
    // Up: 10 + 50 = 60; Average: 5 + floor(60 / 2) = 35; Paeth (up): 1 + 35 = 36.
    expect(inflated(vertical.image.data)).toEqual([50, 60, 35, 36]);
  });

  it('de-interlaces Adam7 images', () => {
    // 3×3 grey, pixel value = its index. For 3×3 the passes 2 and 3 are empty:
    // 1: (0,0)  4: (2,0)  5: (0,2),(2,2)  6: (1,0) / (1,2)  7: (0..2,1)
    const rowsByPass = [[[0]], [[2]], [[6, 8]], [[1], [7]], [[3, 4, 5]]];
    const raw = Buffer.from(rowsByPass.flat().flatMap((row) => [0, ...row]));
    const image = decodeImage(
      png({
        width: 3,
        height: 3,
        colorType: 0,
        interlaced: true,
        rows: [],
        idat: deflateSync(raw),
      }),
    );
    expect(inflated(image.image.data)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('reduces 16-bit samples to 8 bits and honours a grey tRNS key', () => {
    const image = decodeImage(
      png({
        width: 2,
        height: 1,
        colorType: 0,
        bitDepth: 16,
        transparency: [0x12, 0x34],
        rows: [[0x12, 0x34, 0xff, 0x00]],
      }),
    );
    expect(inflated(image.image.data)).toEqual([0x12, 0xff]);
    expect(inflated(image.mask!.data)).toEqual([0, 255]);
  });

  it('embeds JPEG data as it is, inverting CMYK', () => {
    const jpeg = (components: number) =>
      Buffer.from([
        0xff,
        0xd8, // SOI
        0xff,
        0xe0,
        0x00,
        0x04,
        0x00,
        0x00, // APP0, empty
        0xff,
        0xc0,
        0x00,
        0x0b,
        0x08,
        0x00,
        0x20,
        0x00,
        0x40,
        components,
        0,
        0,
        0, // SOF0 64×32
        0xff,
        0xd9, // EOI
      ]);
    const rgb = decodeImage(jpeg(3));
    expect(rgb).toMatchObject({ width: 64, height: 32 });
    expect(rgb.image.dictionary).toMatchObject({ Filter: '/DCTDecode', ColorSpace: '/DeviceRGB' });
    expect(rgb.image.data).toEqual(jpeg(3));
    expect(decodeImage(jpeg(4)).image.dictionary['Decode']).toBe('[1 0 1 0 1 0 1 0]');
  });

  it('refuses malformed, oversized and decompression-bomb images', () => {
    const fails = (bytes: Buffer) => expect(() => decodeImage(bytes)).toThrow(ImageFormatError);
    fails(Buffer.from('AAAA', 'base64'));
    fails(Buffer.from([0xff, 0xd8, 0xff, 0xd9])); // JPEG without a frame
    fails(png({ width: 1, height: 1, colorType: 7, rows: [[0]] })); // unknown colour type
    fails(png({ width: 2, height: 1, colorType: 3, rows: [[0]] })); // palette missing
    fails(
      png({
        width: 5000,
        height: 5000,
        colorType: 0,
        rows: [],
        idat: deflateSync(Buffer.alloc(1)),
      }),
    );
    // Declares 1×1 but inflates to a megabyte: refused without inflating it all.
    fails(
      png({
        width: 1,
        height: 1,
        colorType: 0,
        rows: [],
        idat: deflateSync(Buffer.alloc(1 << 20)),
      }),
    );
    fails(png({ width: 4, height: 4, colorType: 0, rows: [[0, 0, 0, 0]] })); // truncated
    fails(
      png({ width: 1, height: 1, colorType: 0, rows: [], idat: deflateSync(Buffer.from([9, 0])) }),
    );
  });

  it('draws images scaled to fit their box, keeping proportions', () => {
    const doc = newDoc();
    const logo = png({ width: 2, height: 1, colorType: 2, rows: [[1, 2, 3, 4, 5, 6]] });
    doc.image(logo, 48, 48, { fit: [56, 56] });
    doc.image(logo, 48, 120, { fit: [10, 10] });
    const pdf = doc.end().toString('latin1');
    expect(pdf.match(/\/Subtype \/Image/g)).toHaveLength(1); // drawn twice, stored once
    const content = shownContent(doc);
    expect(content).toContain('q 56 0 0 28 48 765.89 cm /Im1 Do Q');
  });
});

/** Uncompressed content of the first page. */
function shownContent(doc: PdfDocument): string {
  const pdf = doc.end();
  return [...objects(pdf).values()]
    .filter((o) => o.stream && !o.dictionary.includes('/Image'))
    .map((o) => o.stream!.toString('latin1'))
    .join('\n');
}
