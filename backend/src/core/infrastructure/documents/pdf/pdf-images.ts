import { deflateSync, inflateSync } from 'node:zlib';

/**
 * PNG and JPEG files → PDF image XObjects.
 *
 * JPEG data is embedded as it is (DCTDecode). PNG data is decoded (inflate,
 * unfilter, de-interlace) and written back as 8-bit samples, with any
 * transparency as a soft mask, so every PNG variant takes the same path.
 * Anything malformed throws an ImageFormatError.
 */
export class ImageFormatError extends Error {
  override readonly name = 'ImageFormatError';
}

/** One stream object: its dictionary entries (PDF syntax, without /Length) and data. */
export interface ImageStream {
  readonly dictionary: Readonly<Record<string, string>>;
  readonly data: Buffer;
}

export interface PdfImage {
  readonly width: number;
  readonly height: number;
  readonly image: ImageStream;
  /** Soft mask (alpha, DeviceGray) when the image has transparency. */
  readonly mask?: ImageStream;
}

/**
 * 4096 × 4096: far beyond what a 56-point logo needs. A small PNG can declare
 * huge dimensions, so this caps the memory one image may take to decode.
 */
const MAX_PIXELS = 4096 * 4096;

export function decodeImage(bytes: Uint8Array): PdfImage {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (data.subarray(0, 8).equals(PNG_SIGNATURE)) return decodePng(data);
  if (data[0] === 0xff && data[1] === 0xd8) return decodeJpeg(data);
  throw new ImageFormatError('Unsupported image: expected PNG or JPEG');
}

function checkSize(width: number, height: number): void {
  if (width < 1 || height < 1 || width * height > MAX_PIXELS) {
    throw new ImageFormatError(`Unsupported image size ${width}×${height}`);
  }
}

// ── JPEG ────────────────────────────────────────────────────────────────────

/** Start-of-frame markers (baseline, extended, progressive, lossless; not DHT/JPG/DAC). */
const SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);
/** Markers without a length field. */
const STANDALONE_MARKERS = new Set([0x01, 0xd0, 0xd1, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8]);

function decodeJpeg(data: Buffer): PdfImage {
  let offset = 2;
  while (offset + 4 <= data.length) {
    if (data[offset] !== 0xff) throw new ImageFormatError('Corrupt JPEG: marker expected');
    const marker = data[offset + 1]!;
    if (marker === 0xff) {
      offset += 1; // fill byte
      continue;
    }
    if (STANDALONE_MARKERS.has(marker)) {
      offset += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) break; // end of image / start of scan
    const length = data.readUInt16BE(offset + 2);
    if (length < 2 || offset + 2 + length > data.length) {
      throw new ImageFormatError('Corrupt JPEG: segment overruns the file');
    }
    if (SOF_MARKERS.has(marker)) {
      if (length < 8) throw new ImageFormatError('Corrupt JPEG: short frame header');
      const precision = data[offset + 4]!;
      const height = data.readUInt16BE(offset + 5);
      const width = data.readUInt16BE(offset + 7);
      const components = data[offset + 9]!;
      if (precision !== 8) throw new ImageFormatError(`Unsupported JPEG precision ${precision}`);
      checkSize(width, height);
      const colorSpace = { 1: '/DeviceGray', 3: '/DeviceRGB', 4: '/DeviceCMYK' }[components];
      if (!colorSpace) throw new ImageFormatError(`Unsupported JPEG with ${components} components`);
      const dictionary: Record<string, string> = {
        ColorSpace: colorSpace,
        BitsPerComponent: '8',
        Filter: '/DCTDecode',
      };
      // CMYK JPEGs are written inverted (Adobe convention); pdfkit does the same.
      if (components === 4) dictionary['Decode'] = '[1 0 1 0 1 0 1 0]';
      return { width, height, image: { dictionary, data } };
    }
    offset += 2 + length;
  }
  throw new ImageFormatError('Corrupt JPEG: no frame header');
}

// ── PNG ─────────────────────────────────────────────────────────────────────

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Samples per pixel by PNG colour type. */
const CHANNELS: Readonly<Record<number, number>> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const BIT_DEPTHS: Readonly<Record<number, readonly number[]>> = {
  0: [1, 2, 4, 8, 16],
  2: [8, 16],
  3: [1, 2, 4, 8],
  4: [8, 16],
  6: [8, 16],
};

/** Adam7 passes: [x start, y start, x step, y step]. */
const ADAM7 = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
] as const;

interface PngHeader {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  interlaced: boolean;
}

function decodePng(data: Buffer): PdfImage {
  let header: PngHeader | undefined;
  let palette: Buffer | undefined;
  let transparency: Buffer | undefined;
  const compressed: Buffer[] = [];

  let offset = PNG_SIGNATURE.length;
  while (offset + 8 <= data.length) {
    const length = data.readUInt32BE(offset);
    const type = data.toString('latin1', offset + 4, offset + 8);
    const start = offset + 8;
    const end = start + length;
    if (end + 4 > data.length) throw new ImageFormatError('Corrupt PNG: chunk overruns the file');
    const body = data.subarray(start, end);
    if (type === 'IHDR') header = readHeader(body);
    else if (type === 'PLTE') palette = body;
    else if (type === 'tRNS') transparency = body;
    else if (type === 'IDAT') compressed.push(body);
    else if (type === 'IEND') break;
    offset = end + 4; // skip the CRC
  }
  if (!header) throw new ImageFormatError('Corrupt PNG: no IHDR chunk');
  if (compressed.length === 0) throw new ImageFormatError('Corrupt PNG: no image data');
  if (header.colorType === 3 && (!palette || palette.length % 3 !== 0 || palette.length === 0)) {
    throw new ImageFormatError('Corrupt PNG: indexed image without a valid palette');
  }

  const samples = readSamples(header, Buffer.concat(compressed));
  return toPdfImage(header, samples, palette, transparency);
}

function readHeader(body: Buffer): PngHeader {
  if (body.length !== 13) throw new ImageFormatError('Corrupt PNG: bad IHDR');
  const header: PngHeader = {
    width: body.readUInt32BE(0),
    height: body.readUInt32BE(4),
    bitDepth: body[8]!,
    colorType: body[9]!,
    interlaced: body[12] === 1,
  };
  if (!BIT_DEPTHS[header.colorType]?.includes(header.bitDepth)) {
    throw new ImageFormatError(
      `Unsupported PNG colour type ${header.colorType} / bit depth ${header.bitDepth}`,
    );
  }
  if (body[10] !== 0 || body[11] !== 0 || body[12]! > 1) {
    throw new ImageFormatError('Unsupported PNG compression, filter or interlace method');
  }
  checkSize(header.width, header.height);
  return header;
}

/** One sample per channel per pixel; 16-bit only for 16-bit images. */
type Samples = Uint8Array | Uint16Array;

interface Pass {
  x0: number;
  y0: number;
  dx: number;
  dy: number;
  width: number;
  height: number;
}

function passesOf({ width, height, interlaced }: PngHeader): Pass[] {
  const layout = interlaced ? ADAM7 : ([[0, 0, 1, 1]] as const);
  return layout
    .map(([x0, y0, dx, dy]) => ({
      x0,
      y0,
      dx,
      dy,
      width: Math.ceil((width - x0) / dx),
      height: Math.ceil((height - y0) / dy),
    }))
    .filter((p) => p.width > 0 && p.height > 0);
}

/**
 * Inflates, unfilters and de-interlaces the image into one sample per channel
 * per pixel, row by row, at the original bit depth.
 */
function readSamples(header: PngHeader, compressed: Buffer): Samples {
  const channels = CHANNELS[header.colorType]!;
  const bitsPerPixel = channels * header.bitDepth;
  const bytesPerPixel = Math.max(1, bitsPerPixel >> 3);
  const passes = passesOf(header);
  const rowBytes = (p: Pass) => Math.ceil((p.width * bitsPerPixel) / 8);
  const expected = passes.reduce((sum, p) => sum + (rowBytes(p) + 1) * p.height, 0);

  let raw: Buffer;
  try {
    // The exact size the header announces; anything larger is refused.
    raw = inflateSync(compressed, { maxOutputLength: expected });
  } catch {
    throw new ImageFormatError('Corrupt PNG: image data does not inflate to its declared size');
  }
  if (raw.length < expected) throw new ImageFormatError('Corrupt PNG: truncated image data');

  const count = header.width * header.height * channels;
  const out = header.bitDepth === 16 ? new Uint16Array(count) : new Uint8Array(count);
  let position = 0;
  for (const pass of passes) {
    const stride = rowBytes(pass);
    let previous = new Uint8Array(stride);
    for (let row = 0; row < pass.height; row++) {
      const filter = raw[position]!;
      const line = Uint8Array.from(raw.subarray(position + 1, position + 1 + stride));
      position += stride + 1;
      unfilter(filter, line, previous, bytesPerPixel);
      const y = pass.y0 + row * pass.dy;
      for (let column = 0; column < pass.width; column++) {
        const x = pass.x0 + column * pass.dx;
        const target = (y * header.width + x) * channels;
        for (let c = 0; c < channels; c++) {
          out[target + c] = sampleAt(line, column * channels + c, header.bitDepth);
        }
      }
      previous = line;
    }
  }
  return out;
}

function unfilter(filter: number, line: Uint8Array, previous: Uint8Array, bpp: number): void {
  for (let i = 0; i < line.length; i++) {
    const left = i >= bpp ? line[i - bpp]! : 0;
    const up = previous[i]!;
    const upLeft = i >= bpp ? previous[i - bpp]! : 0;
    let predictor: number;
    switch (filter) {
      case 0:
        return;
      case 1:
        predictor = left;
        break;
      case 2:
        predictor = up;
        break;
      case 3:
        predictor = (left + up) >> 1;
        break;
      case 4:
        predictor = paeth(left, up, upLeft);
        break;
      default:
        throw new ImageFormatError(`Corrupt PNG: unknown filter type ${filter}`);
    }
    line[i] = (line[i]! + predictor) & 0xff;
  }
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** The index-th sample of an unfiltered scanline. */
function sampleAt(line: Uint8Array, index: number, bitDepth: number): number {
  if (bitDepth === 8) return line[index]!;
  if (bitDepth === 16) return (line[index * 2]! << 8) | line[index * 2 + 1]!;
  const bit = index * bitDepth;
  const shift = 8 - bitDepth - (bit & 7);
  return (line[bit >> 3]! >> shift) & ((1 << bitDepth) - 1);
}

function toPdfImage(
  header: PngHeader,
  samples: Samples,
  palette: Buffer | undefined,
  transparency: Buffer | undefined,
): PdfImage {
  const { width, height, bitDepth, colorType } = header;
  const pixels = width * height;
  const channels = CHANNELS[colorType]!;
  const max = (1 << bitDepth) - 1;
  const to8 = (value: number) => (bitDepth === 16 ? value >> 8 : Math.round((value * 255) / max));

  const hasAlphaChannel = colorType === 4 || colorType === 6;
  const colorChannels = hasAlphaChannel ? channels - 1 : channels;
  const color = Buffer.alloc(pixels * colorChannels);
  const alpha = hasAlphaChannel || transparency ? Buffer.alloc(pixels, 0xff) : undefined;
  let translucent = false;

  // tRNS for grey / RGB: one colour (at the original bit depth) is transparent.
  const key =
    transparency && colorType === 0 && transparency.length >= 2
      ? [transparency.readUInt16BE(0)]
      : transparency && colorType === 2 && transparency.length >= 6
        ? [0, 2, 4].map((o) => transparency.readUInt16BE(o))
        : undefined;

  for (let p = 0; p < pixels; p++) {
    const source = p * channels;
    if (colorType === 3) {
      color[p] = samples[source]!; // palette index, written as 8-bit
      if (alpha && transparency) {
        const index = samples[source]!;
        alpha[p] = index < transparency.length ? transparency[index]! : 0xff;
      }
    } else {
      for (let c = 0; c < colorChannels; c++) {
        color[p * colorChannels + c] = to8(samples[source + c]!);
      }
      if (hasAlphaChannel) alpha![p] = to8(samples[source + colorChannels]!);
      else if (alpha && key?.every((k, c) => samples[source + c] === k)) alpha[p] = 0;
    }
    if (alpha && alpha[p] !== 0xff) translucent = true;
  }

  const colorSpace =
    colorType === 3
      ? `[/Indexed /DeviceRGB ${palette!.length / 3 - 1} <${palette!.toString('hex')}>]`
      : colorChannels === 1
        ? '/DeviceGray'
        : '/DeviceRGB';

  const image: ImageStream = {
    dictionary: { ColorSpace: colorSpace, BitsPerComponent: '8', Filter: '/FlateDecode' },
    data: deflateSync(color),
  };
  if (!alpha || !translucent) return { width, height, image };
  return {
    width,
    height,
    image,
    mask: {
      dictionary: { ColorSpace: '/DeviceGray', BitsPerComponent: '8', Filter: '/FlateDecode' },
      data: deflateSync(alpha),
    },
  };
}
