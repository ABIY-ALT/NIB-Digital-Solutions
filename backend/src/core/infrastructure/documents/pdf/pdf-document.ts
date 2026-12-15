import { randomBytes } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import {
  encodeWinAnsi,
  FONTS,
  lineHeight,
  widthOfText,
  type FontMetrics,
  type FontName,
} from './pdf-fonts.js';
import { decodeImage, type ImageStream, type PdfImage } from './pdf-images.js';

/**
 * A small PDF writer for the document renderer: standard fonts (no
 * embedding), wrapped and aligned text, lines, filled rectangles and PNG /
 * JPEG images. Written in-house on node:zlib, so documents need no
 * third-party PDF or compression library.
 *
 * The drawing API is a subset of pdfkit's, with the same text cursor rules
 * (x / y, top-left origin, line height = font bounding box), so layouts made
 * for pdfkit keep their measurements. All pages stay in memory until end(),
 * which lets the caller go back to a page (switchToPage) to add page numbers.
 */
export type PageSize = 'A4' | 'LETTER';

/** Points (1/72 inch), as pdfkit sizes them. */
const PAGE_SIZES: Readonly<Record<PageSize, readonly [number, number]>> = {
  A4: [595.28, 841.89],
  LETTER: [612, 792],
};

export interface Margins {
  top: number;
  left: number;
  right: number;
  bottom: number;
}

export interface PdfDocumentOptions {
  size: PageSize;
  margins: Margins;
  info?: { Title?: string; Author?: string; Creator?: string };
}

export interface TextOptions {
  /** Wrapping width; default: to the right margin. */
  width?: number;
  align?: 'left' | 'center' | 'right';
  /** Extra space between lines. */
  lineGap?: number;
  characterSpacing?: number;
  /** false: a single line, never wrapped (shortened with "…" when `ellipsis`). */
  lineBreak?: boolean;
  /** Text cut off by the width (lineBreak false) or the height ends in "…". */
  ellipsis?: boolean;
  /** Only the lines that fit in this height are written, and no page is added. */
  height?: number;
}

export interface Page {
  readonly width: number;
  readonly height: number;
  /** Mutable, as in pdfkit: a caller may lower the bottom margin to write a footer. */
  readonly margins: Margins;
}

interface PageState extends Page {
  readonly content: string[];
}

type Rgb = readonly [number, number, number];

const ELLIPSIS = '…';
const BLACK: Rgb = [0, 0, 0];

export class PdfDocument {
  /** Text cursor, in points from the page's top-left corner. */
  x = 0;
  y = 0;

  private readonly pages: PageState[] = [];
  private current!: PageState;
  private fontName: FontName = 'Helvetica';
  private size = 12;
  private fillRgb: Rgb = BLACK;
  private strokeRgb: Rgb = BLACK;
  private strokeWidth = 1;
  private path: string[] = [];
  private readonly images = new Map<Uint8Array, { name: string; image: PdfImage }>();

  constructor(private readonly options: PdfDocumentOptions) {
    this.addPage();
  }

  get page(): Page {
    return this.current;
  }

  // ── Pages ───────────────────────────────────────────────────────────────

  addPage(): this {
    const [width, height] = PAGE_SIZES[this.options.size];
    this.current = { width, height, margins: { ...this.options.margins }, content: [] };
    this.pages.push(this.current);
    this.x = this.current.margins.left;
    this.y = this.current.margins.top;
    return this;
  }

  bufferedPageRange(): { start: number; count: number } {
    return { start: 0, count: this.pages.length };
  }

  switchToPage(index: number): this {
    const page = this.pages[index];
    if (!page) throw new RangeError(`No page ${index}`);
    this.current = page;
    return this;
  }

  // ── Styles ──────────────────────────────────────────────────────────────

  font(name: FontName): this {
    this.fontName = name;
    return this;
  }

  fontSize(size: number): this {
    this.size = size;
    return this;
  }

  fillColor(color: string): this {
    this.fillRgb = parseColor(color);
    return this;
  }

  strokeColor(color: string): this {
    this.strokeRgb = parseColor(color);
    return this;
  }

  lineWidth(width: number): this {
    this.strokeWidth = width;
    return this;
  }

  // ── Shapes and images ───────────────────────────────────────────────────

  moveTo(x: number, y: number): this {
    this.path.push(`${num(x)} ${num(this.current.height - y)} m`);
    return this;
  }

  lineTo(x: number, y: number): this {
    this.path.push(`${num(x)} ${num(this.current.height - y)} l`);
    return this;
  }

  rect(x: number, y: number, width: number, height: number): this {
    this.path.push(
      `${num(x)} ${num(this.current.height - y - height)} ${num(width)} ${num(height)} re`,
    );
    return this;
  }

  stroke(): this {
    this.current.content.push(
      `q ${num(this.strokeWidth)} w ${rgb(this.strokeRgb)} RG ${this.path.join(' ')} S Q`,
    );
    this.path = [];
    return this;
  }

  /** Fills the current path; with a colour, that also becomes the fill colour. */
  fill(color?: string): this {
    if (color !== undefined) this.fillColor(color);
    this.current.content.push(`q ${rgb(this.fillRgb)} rg ${this.path.join(' ')} f Q`);
    this.path = [];
    return this;
  }

  /**
   * Draws a PNG or JPEG with its top-left corner at (x, y), scaled to fit the
   * box and keeping its proportions. Throws ImageFormatError when the bytes
   * are not a readable image. The cursor does not move.
   */
  image(bytes: Uint8Array, x: number, y: number, options: { fit: [number, number] }): this {
    let entry = this.images.get(bytes);
    if (!entry) {
      entry = { name: `Im${this.images.size + 1}`, image: decodeImage(bytes) };
      this.images.set(bytes, entry);
    }
    const { width, height } = entry.image;
    const scale = Math.min(options.fit[0] / width, options.fit[1] / height);
    const w = width * scale;
    const h = height * scale;
    this.current.content.push(
      `q ${num(w)} 0 0 ${num(h)} ${num(x)} ${num(this.current.height - y - h)} cm /${entry.name} Do Q`,
    );
    return this;
  }

  // ── Text ────────────────────────────────────────────────────────────────

  /**
   * Writes text at (x, y) or, without them, at the cursor, wrapping it at
   * `width`; the cursor ends below the last line. Text that runs past the
   * bottom margin continues on a new page (unless `height` or lineBreak false).
   */
  text(text: string, options?: TextOptions): this;
  text(text: string, x: number, y: number, options?: TextOptions): this;
  text(text: string, xOrOptions?: number | TextOptions, y?: number, more?: TextOptions): this {
    let options: TextOptions = more ?? {};
    if (typeof xOrOptions === 'object') options = xOrOptions;
    else {
      if (xOrOptions !== undefined) this.x = xOrOptions;
      if (y !== undefined) this.y = y;
    }
    const font = FONTS[this.fontName];
    const width = options.width ?? this.current.width - this.x - this.current.margins.right;
    const spacing = options.characterSpacing ?? 0;
    const advance = lineHeight(font, this.size) + (options.lineGap ?? 0);
    let lines = this.layout(text, width, options);

    if (options.height !== undefined) {
      const bottom = this.y + options.height;
      const fit = lines.findIndex(
        (_, i) => this.y + i * advance + lineHeight(font, this.size) > bottom,
      );
      if (fit !== -1) {
        lines = lines.slice(0, fit);
        if (options.ellipsis && fit > 0) {
          lines[fit - 1] = this.ellipsize(`${lines[fit - 1]!}${ELLIPSIS}`, width, spacing);
        }
      }
    }

    for (const line of lines) {
      const pageBottom = this.current.height - this.current.margins.bottom;
      if (
        options.height === undefined &&
        options.lineBreak !== false &&
        this.y + lineHeight(font, this.size) > pageBottom
      ) {
        const x = this.x;
        this.addPage();
        this.x = x;
      }
      if (line) this.drawLine(font, line, width, spacing, options.align ?? 'left');
      this.y += advance;
    }
    return this;
  }

  /** Height `text` takes when written with these options at the current font and size. */
  heightOfString(text: string, options: TextOptions = {}): number {
    const font = FONTS[this.fontName];
    const width = options.width ?? this.current.width - this.x - this.current.margins.right;
    const lines = this.layout(text, width, { ...options, height: undefined });
    return lines.length * (lineHeight(font, this.size) + (options.lineGap ?? 0));
  }

  private drawLine(
    font: FontMetrics,
    line: string,
    width: number,
    spacing: number,
    align: 'left' | 'center' | 'right',
  ): void {
    const lineWidth = widthOfText(font, line, this.size, spacing);
    const offset =
      align === 'right' ? width - lineWidth : align === 'center' ? (width - lineWidth) / 2 : 0;
    const baseline = this.current.height - (this.y + (font.ascender / 1000) * this.size);
    const bytes = Buffer.from(encodeWinAnsi(line)).toString('hex');
    this.current.content.push(
      `BT /${font.resource} ${num(this.size)} Tf ${rgb(this.fillRgb)} rg ${num(spacing)} Tc ` +
        `1 0 0 1 ${num(this.x + offset)} ${num(baseline)} Tm <${bytes}> Tj ET`,
    );
  }

  /** Splits text into the lines it is written on. Empty text has no lines. */
  private layout(text: string, width: number, options: TextOptions): string[] {
    if (text === '') return [];
    const spacing = options.characterSpacing ?? 0;
    const font = FONTS[this.fontName];
    const measure = (s: string) => widthOfText(font, s, this.size, spacing);
    const paragraphs = text.replaceAll(/\r\n?/g, '\n').split('\n');
    if (options.lineBreak === false) {
      const line = paragraphs.join(' ');
      return [
        options.ellipsis && measure(line) > width ? this.ellipsize(line, width, spacing) : line,
      ];
    }
    return paragraphs.flatMap((paragraph) => wrap(paragraph, width, measure));
  }

  /** Shortens `line` until it fits `width` with a trailing ellipsis. */
  private ellipsize(line: string, width: number, spacing: number): string {
    const font = FONTS[this.fontName];
    const chars = [...line.replace(new RegExp(`${ELLIPSIS}$`), '')];
    const fits = () =>
      widthOfText(font, `${chars.join('').trimEnd()}${ELLIPSIS}`, this.size, spacing) <= width;
    while (chars.length > 0 && !fits()) chars.pop();
    return `${chars.join('').trimEnd()}${ELLIPSIS}`;
  }

  // ── Output ──────────────────────────────────────────────────────────────

  /** The finished PDF file. */
  end(): Buffer {
    const file = new ObjectWriter();
    const catalog = file.reserve();
    const pagesRef = file.reserve();
    const info = file.add(this.infoDictionary());

    const fonts = (Object.keys(FONTS) as FontName[]).map(
      (name) =>
        `/${FONTS[name].resource} ${file.add(
          `<< /Type /Font /Subtype /Type1 /BaseFont /${name} /Encoding /WinAnsiEncoding >>`,
        )} 0 R`,
    );
    const xObjects = [...this.images.values()].map(({ name, image }) => {
      const mask = image.mask ? file.addStream(imageDictionary(image, image.mask)) : undefined;
      const ref = file.addStream(
        imageDictionary(image, image.image, mask ? { SMask: `${mask} 0 R` } : {}),
      );
      return `/${name} ${ref} 0 R`;
    });
    const resources = file.add(
      `<< /ProcSet [/PDF /Text /ImageB /ImageC /ImageI] /Font << ${fonts.join(' ')} >>` +
        (xObjects.length ? ` /XObject << ${xObjects.join(' ')} >>` : '') +
        ' >>',
    );

    const kids = this.pages.map((page) => {
      const contents = file.addStream({
        dictionary: { Filter: '/FlateDecode' },
        data: deflateSync(Buffer.from(page.content.join('\n'), 'latin1')),
      });
      return file.add(
        `<< /Type /Page /Parent ${pagesRef} 0 R /MediaBox [0 0 ${num(page.width)} ${num(page.height)}]` +
          ` /Resources ${resources} 0 R /Contents ${contents} 0 R >>`,
      );
    });
    file.set(
      pagesRef,
      `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`,
    );
    file.set(catalog, `<< /Type /Catalog /Pages ${pagesRef} 0 R >>`);
    return file.finish(catalog, info);
  }

  private infoDictionary(): string {
    const { Title, Author, Creator } = this.options.info ?? {};
    const entries = Object.entries({ Title, Author, Creator, Producer: 'AppCore' })
      .filter((entry): entry is [string, string] => !!entry[1])
      .map(([key, value]) => `/${key} ${textString(value)}`);
    return `<< ${entries.join(' ')} /CreationDate (D:${pdfDate(new Date())}) >>`;
  }
}

// ── Line breaking ───────────────────────────────────────────────────────────

/**
 * Pieces a line may break after: a word with its trailing spaces, or a word
 * part ending in a hyphen between two letters ("well-|known").
 */
function breakable(paragraph: string): string[] {
  const chars = [...paragraph];
  const pieces: string[] = [];
  let piece = '';
  chars.forEach((char, i) => {
    piece += char;
    const next = chars[i + 1];
    if (next === undefined) return;
    const afterSpace = /\s/u.test(char) && !/\s/u.test(next);
    const afterHyphen = char === '-' && /\p{L}/u.test(next) && /\p{L}/u.test(chars[i - 1] ?? '');
    if (afterSpace || afterHyphen) {
      pieces.push(piece);
      piece = '';
    }
  });
  if (piece) pieces.push(piece);
  return pieces;
}

/** Greedy line filling; a piece wider than the line is broken between characters. */
function wrap(paragraph: string, width: number, measure: (s: string) => number): string[] {
  if (paragraph === '') return [''];
  const lines: string[] = [];
  let line = '';
  for (const piece of breakable(paragraph)) {
    if (measure(`${line}${piece}`.trimEnd()) <= width) {
      line += piece;
      continue;
    }
    if (line) lines.push(line.trimEnd());
    let rest = [...piece];
    while (rest.length > 1 && measure(rest.join('').trimEnd()) > width) {
      let count = 1;
      while (count < rest.length && measure(rest.slice(0, count + 1).join('')) <= width) count++;
      lines.push(rest.slice(0, count).join(''));
      rest = rest.slice(count);
    }
    line = rest.join('');
  }
  lines.push(line.trimEnd());
  return lines;
}

// ── PDF syntax ──────────────────────────────────────────────────────────────

/** A number as PDF writes it: at most three decimals, never an exponent. */
function num(value: number): string {
  if (!Number.isFinite(value)) return '0';
  const rounded = Math.round(value * 1000) / 1000;
  return Object.is(rounded, -0) || Math.abs(rounded) < 0.001 ? '0' : String(rounded);
}

/** "#rgb" / "#rrggbb" → 0-1 components; anything else prints black. */
function parseColor(color: string): Rgb {
  const match = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color.trim());
  if (!match) return BLACK;
  const hex = match[1]!.length === 3 ? [...match[1]!].map((c) => c + c).join('') : match[1]!;
  return [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255) as unknown as Rgb;
}

const rgb = ([r, g, b]: Rgb): string => `${num(r)} ${num(g)} ${num(b)}`;

/** A text string in UTF-16BE (hex, with byte order mark): any character, no escaping. */
function textString(value: string): string {
  return `<feff${Buffer.from(value, 'utf16le').swap16().toString('hex')}>`;
}

function pdfDate(date: Date): string {
  return `${date.toISOString().replaceAll(/[-:T]/g, '').slice(0, 14)}Z`;
}

function imageDictionary(
  image: PdfImage,
  stream: ImageStream,
  extra: Record<string, string> = {},
): ImageStream {
  return {
    dictionary: {
      Type: '/XObject',
      Subtype: '/Image',
      Width: String(image.width),
      Height: String(image.height),
      ...stream.dictionary,
      ...extra,
    },
    data: stream.data,
  };
}

/** Numbers the objects and writes the file with its cross-reference table. */
class ObjectWriter {
  private readonly objects: (Buffer | undefined)[] = [];

  reserve(): number {
    this.objects.push(undefined);
    return this.objects.length;
  }

  add(body: string): number {
    const ref = this.reserve();
    this.set(ref, body);
    return ref;
  }

  set(ref: number, body: string): void {
    this.objects[ref - 1] = Buffer.from(`${ref} 0 obj\n${body}\nendobj\n`, 'latin1');
  }

  addStream({ dictionary, data }: ImageStream): number {
    const ref = this.reserve();
    const entries = Object.entries({ ...dictionary, Length: String(data.length) })
      .map(([key, value]) => `/${key} ${value}`)
      .join(' ');
    this.objects[ref - 1] = Buffer.concat([
      Buffer.from(`${ref} 0 obj\n<< ${entries} >>\nstream\n`, 'latin1'),
      data,
      Buffer.from('\nendstream\nendobj\n', 'latin1'),
    ]);
    return ref;
  }

  finish(root: number, info: number): Buffer {
    // The second line marks the file as binary for transfer programs.
    const parts: Buffer[] = [Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
    let offset = parts[0]!.length;
    const offsets: number[] = [];
    this.objects.forEach((object, i) => {
      if (!object) throw new Error(`PDF object ${i + 1} was reserved but never written`);
      offsets.push(offset);
      parts.push(object);
      offset += object.length;
    });
    const id = randomBytes(16).toString('hex');
    const xref = [
      'xref',
      `0 ${this.objects.length + 1}`,
      '0000000000 65535 f ',
      ...offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n `),
      'trailer',
      `<< /Size ${this.objects.length + 1} /Root ${root} 0 R /Info ${info} 0 R /ID [<${id}> <${id}>] >>`,
      'startxref',
      String(offset),
      '%%EOF',
      '',
    ].join('\n');
    parts.push(Buffer.from(xref, 'latin1'));
    return Buffer.concat(parts);
  }
}
