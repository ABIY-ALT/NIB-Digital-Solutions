/**
 * The PDF standard fonts the documents use (Helvetica, Helvetica-Bold,
 * Helvetica-Oblique) with WinAnsiEncoding. Every PDF reader ships these
 * fonts, so nothing is embedded; the widths below are what line breaking and
 * alignment measure with.
 *
 * Widths are in 1/1000 em for the character codes 32-255 of WinAnsiEncoding,
 * from Adobe's Core 14 AFM files: Copyright (c) 1985, 1987, 1989, 1990, 1997
 * Adobe Systems Incorporated. All Rights Reserved. Helvetica is a trademark
 * of Linotype-Hell AG and/or its subsidiaries. Adobe permits the AFM files to
 * be used, copied and distributed for any purpose with this notice retained.
 */
export type FontName = 'Helvetica' | 'Helvetica-Bold' | 'Helvetica-Oblique';

export interface FontMetrics {
  /** PDF resource name used in content streams (/F1, /F2, …). */
  readonly resource: string;
  readonly ascender: number;
  readonly descender: number;
  /** Space between lines: font bounding-box height minus (ascender − descender). */
  readonly lineGap: number;
  /** Widths of the codes 32-255; 0 for codes WinAnsiEncoding leaves undefined. */
  readonly widths: readonly number[];
}

// prettier-ignore
const HELVETICA_WIDTHS = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556,
  1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556,
  333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556,
  556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584, 0,
  556, 0, 222, 556, 333, 1000, 556, 556, 333, 1000, 667, 333, 1000, 0, 611, 0,
  0, 222, 222, 333, 333, 350, 556, 1000, 333, 1000, 500, 333, 944, 0, 500, 500,
  278, 333, 556, 556, 556, 556, 260, 556, 333, 737, 370, 556, 584, 333, 737, 333,
  400, 584, 333, 333, 333, 556, 537, 278, 333, 333, 365, 556, 834, 834, 834, 611,
  667, 667, 667, 667, 667, 667, 1000, 722, 667, 667, 667, 667, 278, 278, 278, 278,
  722, 722, 778, 778, 778, 778, 778, 584, 778, 722, 722, 722, 722, 667, 667, 611,
  556, 556, 556, 556, 556, 556, 889, 500, 556, 556, 556, 556, 278, 278, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 584, 611, 556, 556, 556, 556, 500, 556, 500,
];

// prettier-ignore
const HELVETICA_BOLD_WIDTHS = [
  278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278,
  556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611,
  975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778,
  667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556,
  333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611,
  611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584, 0,
  556, 0, 278, 556, 500, 1000, 556, 556, 333, 1000, 667, 333, 1000, 0, 611, 0,
  0, 278, 278, 500, 500, 350, 556, 1000, 333, 1000, 556, 333, 944, 0, 500, 556,
  278, 333, 556, 556, 556, 556, 280, 556, 333, 737, 370, 556, 584, 333, 737, 333,
  400, 584, 333, 333, 333, 611, 556, 278, 333, 333, 365, 556, 834, 834, 834, 611,
  722, 722, 722, 722, 722, 722, 1000, 722, 667, 667, 667, 667, 278, 278, 278, 278,
  722, 722, 778, 778, 778, 778, 778, 584, 778, 722, 722, 722, 722, 667, 667, 611,
  556, 556, 556, 556, 556, 556, 889, 556, 556, 556, 556, 556, 278, 278, 278, 278,
  611, 611, 611, 611, 611, 611, 611, 584, 611, 611, 611, 611, 611, 556, 611, 556,
];

export const FONTS: Readonly<Record<FontName, FontMetrics>> = {
  Helvetica: {
    resource: 'F1',
    ascender: 718,
    descender: -207,
    lineGap: 231,
    widths: HELVETICA_WIDTHS,
  },
  'Helvetica-Bold': {
    resource: 'F2',
    ascender: 718,
    descender: -207,
    lineGap: 265,
    widths: HELVETICA_BOLD_WIDTHS,
  },
  // The oblique cut has the same widths as the upright one.
  'Helvetica-Oblique': {
    resource: 'F3',
    ascender: 718,
    descender: -207,
    lineGap: 231,
    widths: HELVETICA_WIDTHS,
  },
};

/** WinAnsiEncoding codes 128-159, which differ from Latin-1 (the rest of 160-255 match it). */
const WIN_ANSI_HIGH: Readonly<Record<number, number>> = {
  0x20ac: 0x80,
  0x201a: 0x82,
  0x0192: 0x83,
  0x201e: 0x84,
  0x2026: 0x85,
  0x2020: 0x86,
  0x2021: 0x87,
  0x02c6: 0x88,
  0x2030: 0x89,
  0x0160: 0x8a,
  0x2039: 0x8b,
  0x0152: 0x8c,
  0x017d: 0x8e,
  0x2018: 0x91,
  0x2019: 0x92,
  0x201c: 0x93,
  0x201d: 0x94,
  0x2022: 0x95,
  0x2013: 0x96,
  0x2014: 0x97,
  0x02dc: 0x98,
  0x2122: 0x99,
  0x0161: 0x9a,
  0x203a: 0x9b,
  0x0153: 0x9c,
  0x017e: 0x9e,
  0x0178: 0x9f,
};

const QUESTION_MARK = 0x3f;

function winAnsiCode(codePoint: number): number | undefined {
  if (codePoint >= 0x20 && codePoint <= 0x7e) return codePoint;
  if (codePoint >= 0xa0 && codePoint <= 0xff) return codePoint;
  return WIN_ANSI_HIGH[codePoint];
}

/**
 * Text → WinAnsiEncoding bytes. Whitespace becomes a space; a letter outside
 * the encoding falls back to its unaccented form ("ā" → "a") and anything else
 * to "?". The built-in fonts have no glyphs beyond WinAnsi (no Ethiopic).
 */
export function encodeWinAnsi(text: string): Uint8Array {
  const codes: number[] = [];
  for (const char of text) {
    const codePoint = char.codePointAt(0)!;
    if (/\s/u.test(char)) {
      codes.push(0x20);
      continue;
    }
    const direct = winAnsiCode(codePoint);
    if (direct !== undefined) {
      codes.push(direct);
      continue;
    }
    const base = char.normalize('NFKD').replaceAll(/\p{M}/gu, '');
    const fallback = base.length === 1 ? winAnsiCode(base.codePointAt(0)!) : undefined;
    codes.push(fallback ?? QUESTION_MARK);
  }
  return Uint8Array.from(codes);
}

/** Width of `text` in points at `size`, plus `characterSpacing` between characters. */
export function widthOfText(
  font: FontMetrics,
  text: string,
  size: number,
  characterSpacing = 0,
): number {
  const codes = encodeWinAnsi(text);
  let units = 0;
  for (const code of codes) units += font.widths[code - 32] ?? 0;
  return (units / 1000) * size + characterSpacing * Math.max(0, codes.length - 1);
}

/** Distance between two baselines (pdfkit's currentLineHeight(true)). */
export const lineHeight = (font: FontMetrics, size: number): number =>
  ((font.ascender + font.lineGap - font.descender) / 1000) * size;
