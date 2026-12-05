/**
 * Reading a page's content stream — where each glyph actually sits.
 *
 * A PDF has no sentences, only operators that draw glyphs at given positions. For
 * text to be **removed from the document** rather than covered with a rectangle,
 * one has to know which byte in the content stream corresponds to which glyph and
 * how much space that glyph takes. That is what this file works out.
 *
 * The rule that shapes everything else: **when it is not known, it is not
 * touched.** A stream that uses a font without a widths table, a Type3 font or
 * text inside a Form XObject is not turned into guesswork here; the code reports
 * that it cannot. A redaction that quietly misses part of the text is worse than
 * no redaction at all — in the first case the user believes the job is done.
 *
 * Deliberately free of DOM and of pdf.js: the same code runs in the browser and
 * in the checks under Node.
 */

import { PDFArray, PDFDict, PDFName, PDFNull, PDFNumber, PDFRawStream, decodePDFRawStream } from 'pdf-lib';
import type { PDFObject, PDFPage } from 'pdf-lib';

import type { Rect, Rgb } from './annotations.js';
import { winAnsiCodePoint, type StandardWidths } from './text.js';

/* ── matrice ─────────────────────────────────────────────────────────── */

/** `[a b c d e f]`, the way PDF writes them. */
export type Matrix = [number, number, number, number, number, number];

export const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

/** `m` then `n` — the order as in the PDF: the left one first, then the right. */
export function multiply(m: Matrix, n: Matrix): Matrix {
  return [
    m[0] * n[0] + m[1] * n[2],
    m[0] * n[1] + m[1] * n[3],
    m[2] * n[0] + m[3] * n[2],
    m[2] * n[1] + m[3] * n[3],
    m[4] * n[0] + m[5] * n[2] + n[4],
    m[4] * n[1] + m[5] * n[3] + n[5],
  ];
}

export function apply(m: Matrix, x: number, y: number): [number, number] {
  return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
}

/* ── lexical scanning ────────────────────────────────────────────────── */

const WHITESPACE = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]);
const DELIMITER = new Set([0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25]);

export type Token =
  | { kind: 'number'; start: number; end: number; value: number }
  /** `unclosed` when the stream ended before the string did: everything in between is inside it. */
  | { kind: 'string'; start: number; end: number; bytes: Uint8Array; unclosed?: boolean }
  | { kind: 'name'; start: number; end: number; value: string }
  | { kind: 'array-open' | 'array-close'; start: number; end: number }
  | { kind: 'dict-open' | 'dict-close'; start: number; end: number }
  /** `true`, `false` and `null`: values like the numbers, and not operators. */
  | { kind: 'keyword'; start: number; end: number }
  | { kind: 'operator'; start: number; end: number; value: string };

function isRegular(byte: number): boolean {
  return !WHITESPACE.has(byte) && !DELIMITER.has(byte);
}

function hexValue(byte: number): number {
  if (byte >= 0x30 && byte <= 0x39) return byte - 0x30;
  if (byte >= 0x41 && byte <= 0x46) return byte - 0x37;
  if (byte >= 0x61 && byte <= 0x66) return byte - 0x57;
  return -1;
}

/**
 * Splits the stream into tokens, each with its own byte range.
 *
 * The ranges are why this exists: the output is not reassembled from scratch, a
 * replacement is spliced into the source bytes only where it belongs. Everything
 * this code does not understand stays untouched, byte for byte.
 */
export function tokenize(bytes: Uint8Array): Token[] {
  const tokens: Token[] = [];
  let i = 0;

  while (i < bytes.length) {
    const byte = bytes[i]!;

    if (WHITESPACE.has(byte)) {
      i++;
      continue;
    }

    // A comment to the end of the line.
    if (byte === 0x25) {
      while (i < bytes.length && bytes[i] !== 0x0a && bytes[i] !== 0x0d) i++;
      continue;
    }

    const start = i;

    if (byte === 0x5b) {
      tokens.push({ kind: 'array-open', start, end: ++i });
      continue;
    }
    if (byte === 0x5d) {
      tokens.push({ kind: 'array-close', start, end: ++i });
      continue;
    }

    if (byte === 0x3c) {
      if (bytes[i + 1] === 0x3c) {
        i += 2;
        tokens.push({ kind: 'dict-open', start, end: i });
        continue;
      }
      // A hexadecimal string.
      i++;
      const out: number[] = [];
      let high = -1;
      while (i < bytes.length && bytes[i] !== 0x3e) {
        const value = hexValue(bytes[i]!);
        i++;
        if (value < 0) continue;
        if (high < 0) high = value;
        else {
          out.push(high * 16 + value);
          high = -1;
        }
      }
      // An odd number of digits: the last is padded with a zero, as the spec requires.
      if (high >= 0) out.push(high * 16);
      const unclosed = i >= bytes.length;
      i++; // '>'
      tokens.push({ kind: 'string', start, end: i, bytes: Uint8Array.from(out), unclosed });
      continue;
    }

    if (byte === 0x3e && bytes[i + 1] === 0x3e) {
      i += 2;
      tokens.push({ kind: 'dict-close', start, end: i });
      continue;
    }

    if (byte === 0x28) {
      i++;
      const out: number[] = [];
      let depth = 1;
      while (i < bytes.length) {
        const ch = bytes[i]!;
        if (ch === 0x5c) {
          const next = bytes[i + 1];
          i += 2;
          if (next === undefined) break;
          switch (next) {
            case 0x6e: out.push(0x0a); break;
            case 0x72: out.push(0x0d); break;
            case 0x74: out.push(0x09); break;
            case 0x62: out.push(0x08); break;
            case 0x66: out.push(0x0c); break;
            case 0x0a: break; // a line continuation
            case 0x0d:
              if (bytes[i] === 0x0a) i++;
              break;
            default:
              if (next >= 0x30 && next <= 0x37) {
                // Oktalno, do tri znamenke.
                let code = next - 0x30;
                for (let k = 0; k < 2; k++) {
                  const digit = bytes[i];
                  if (digit === undefined || digit < 0x30 || digit > 0x37) break;
                  code = code * 8 + (digit - 0x30);
                  i++;
                }
                out.push(code & 0xff);
              } else {
                out.push(next);
              }
          }
          continue;
        }
        if (ch === 0x28) depth++;
        if (ch === 0x29) {
          depth--;
          if (depth === 0) {
            i++;
            break;
          }
        }
        out.push(ch);
        i++;
      }
      tokens.push({ kind: 'string', start, end: i, bytes: Uint8Array.from(out), unclosed: depth > 0 });
      continue;
    }

    if (byte === 0x2f) {
      i++;
      let name = '';
      while (i < bytes.length && isRegular(bytes[i]!)) {
        if (bytes[i] === 0x23 && hexValue(bytes[i + 1] ?? -1) >= 0 && hexValue(bytes[i + 2] ?? -1) >= 0) {
          name += String.fromCharCode(hexValue(bytes[i + 1]!) * 16 + hexValue(bytes[i + 2]!));
          i += 3;
          continue;
        }
        name += String.fromCharCode(bytes[i]!);
        i++;
      }
      tokens.push({ kind: 'name', start, end: i, value: name });
      continue;
    }

    // Braces `{}` occur only in shading functions; they are skipped as a character.
    if (byte === 0x7b || byte === 0x7d) {
      i++;
      tokens.push({ kind: 'operator', start, end: i, value: String.fromCharCode(byte) });
      continue;
    }

    let raw = '';
    while (i < bytes.length && isRegular(bytes[i]!)) {
      raw += String.fromCharCode(bytes[i]!);
      i++;
    }
    if (raw.length === 0) {
      // An unknown delimiter — advance so we do not get stuck.
      i++;
      continue;
    }

    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(raw)) {
      tokens.push({ kind: 'number', start, end: i, value: Number(raw) });
      continue;
    }

    if (raw === 'true' || raw === 'false' || raw === 'null') {
      tokens.push({ kind: 'keyword', start, end: i });
      continue;
    }

    // An inline image: raw bytes follow `ID` up to `EI`.
    if (raw === 'BI') {
      const idAt = indexOfOperator(bytes, i, 'ID');
      if (idAt >= 0) {
        const eiAt = indexOfOperator(bytes, idAt + 2, 'EI');
        i = eiAt >= 0 ? eiAt + 2 : bytes.length;
      }
      tokens.push({ kind: 'operator', start, end: i, value: 'BI' });
      continue;
    }

    tokens.push({ kind: 'operator', start, end: i, value: raw });
  }

  return tokens;
}

/** Looks for an operator as a standalone word, not as part of a byte string. */
function indexOfOperator(bytes: Uint8Array, from: number, word: string): number {
  const first = word.charCodeAt(0);
  const second = word.charCodeAt(1);
  for (let i = from; i + 1 < bytes.length; i++) {
    if (bytes[i] !== first || bytes[i + 1] !== second) continue;
    const before = i === 0 ? 0x20 : bytes[i - 1]!;
    const after = bytes[i + 2];
    if (!WHITESPACE.has(before) && !DELIMITER.has(before)) continue;
    if (after !== undefined && isRegular(after)) continue;
    return i;
  }
  return -1;
}

/**
 * Whether every inline image ends where it was taken to end.
 *
 * The bytes of a picture can hold ` EI ` themselves. Read as its end, the rest of
 * the picture is taken for operators — and a stray bracket in it for a string that
 * swallows the text after it, which is then on the page and not in what was read.
 * One end for each picture is certain; one more anywhere is not.
 *
 * Readers do not agree on what an end is: pdf.js wants no space in front of it. So
 * inside a picture every `EI` counts, whatever stands around it — the picture may
 * have ended there, and what follows be the page — and after one, every `EI` that
 * is not the beginning of a longer word.
 */
function imagesEndOnce(bytes: Uint8Array, tokens: Token[]): boolean {
  const images = tokens.filter((token) => token.kind === 'operator' && token.value === 'BI');
  if (images.length === 0) return true;
  let ends = 0;
  let image = 0;
  for (let i = images[0]!.start; i + 1 < bytes.length; i++) {
    if (bytes[i] !== 0x45 || bytes[i + 1] !== 0x49) continue;
    while (image + 1 < images.length && images[image + 1]!.start <= i) image++;
    const after = bytes[i + 2];
    if (i < images[image]!.end || after === undefined || !isRegular(after)) ends++;
  }
  return ends === images.length;
}

/** Every operator a content stream can have. `ID` and `EI` are inside the one read as `BI`. */
const OPERATORS = new Set(
  (
    'b B b* B* BDC BI BMC BT BX c cm CS cs d d0 d1 Do DP EMC ET EX f F f* G g gs h i j J K k l m M MP n ' +
    'q Q re RG rg ri s S SC sc SCN scn sh T* Tc Td TD Tf Tj TJ TL Tm Tr Ts Tw Tz v w W W* y \' "'
  ).split(' '),
);

/**
 * What the operators that place and draw text are given: a number, a string, a name.
 *
 * Readers mend what is not quite so, each in its own way. `15-0` is 150 to pdf.js
 * and no number here, and an operand too many is dropped by one from the front and
 * by another from the back — so the text is drawn in one place and looked for in
 * another, and a deletion that does not find it says it is gone.
 */
const OPERANDS = new Map([
  ['cm', 'nnnnnn'],
  ['Tm', 'nnnnnn'],
  ['Td', 'nn'],
  ['TD', 'nn'],
  ['Tf', '/n'],
  ['Do', '/'],
  ['gs', '/'],
  ['Tc', 'n'],
  ['Tw', 'n'],
  ['Tz', 'n'],
  ['TL', 'n'],
  ['Ts', 'n'],
  ['Tr', 'n'],
  ['Tj', 's'],
  ["'", 's'],
  ['"', 'nns'],
  ['Do', '/'],
  ['gs', '/'],
]);

/** Whether an operator is one there is, with what it has to be given. */
function inStep(operator: string, operands: Token[]): boolean {
  if (operator === 'TJ') {
    return (
      operands[0]?.kind === 'array-open' &&
      operands[operands.length - 1]!.kind === 'array-close' &&
      operands.slice(1, -1).every((o) => o.kind === 'string' || o.kind === 'number')
    );
  }
  // Numbers, and behind them a pattern. With two names readers do not agree which it is.
  if (operator === 'scn' || operator === 'SCN') {
    return operands.every((o, i) => o.kind === 'number' || (o.kind === 'name' && i === operands.length - 1));
  }
  const wanted = OPERANDS.get(operator);
  if (wanted === undefined) return OPERATORS.has(operator);
  const letter = { number: 'n', string: 's', name: '/' } as Partial<Record<Token['kind'], string>>;
  return operands.length === wanted.length && operands.every((o, i) => letter[o.kind] === wanted[i]);
}

/** A name as the stream gave it, already decoded: pdf-lib decodes what it is given once more. */
const named = (value: string): PDFName => PDFName.of(value.replace(/#/g, '#23'));

/* ── fonts ───────────────────────────────────────────────────────────── */

/**
 * The bytes of a stream as they are meant — or an error, where pdf-lib would give
 * others and not say so.
 *
 * It does not undo a predictor, and it does not know the short names of the keys,
 * which other readers take. Read past, a stream with words in it has none.
 */
export function decoded(stream: PDFRawStream): Uint8Array {
  const { dict } = stream;
  for (const key of ['F', 'DP', 'FFilter', 'FDecodeParms']) {
    if (dict.has(PDFName.of(key))) throw new Error(`a stream written with /${key}`);
  }
  const raw = dict.lookup(PDFName.of('DecodeParms'));
  for (const parms of raw instanceof PDFArray ? raw.asArray().map((_, i) => raw.lookup(i)) : [raw]) {
    if (parms === undefined || parms === PDFNull) continue;
    if (!(parms instanceof PDFDict)) throw new Error('a stream whose parameters cannot be read');
    const predictor = parms.lookup(PDFName.of('Predictor'));
    if (predictor !== undefined && !(predictor instanceof PDFNumber && predictor.asNumber() === 1)) {
      throw new Error('a stream with a predictor');
    }
  }
  return decodePDFRawStream(stream).decode();
}

/**
 * What has to be known about a font for its glyphs to be measured.
 *
 * How the font looks is of no interest — only how much space each code takes and
 * how many bytes one code is. Without that there is no telling where one glyph
 * ends and the next begins, and therefore no telling what is inside a rectangle.
 */
export interface FontInfo {
  name: string;
  /** `/BaseFont` without its subset prefix. */
  baseFont: string;
  /** A composite font with Identity encoding — two bytes per code. */
  twoByte: boolean;
  /** The width of a code in thousandths of a text unit. */
  widthOf(code: number): number;
  /**
   * Code → character, where it is reliably known.
   *
   * `null` means the code cannot be turned into a letter: without `/ToUnicode`
   * and without a known encoding the text can be removed but not read — so it
   * cannot be offered for rewriting either.
   */
  decode(code: number): string | null;
  /**
   * Character → code: `decode` read backwards.
   *
   * This is what lets a line be retyped **in the document's own font** rather
   * than in ours. `null` means this font cannot write that character — an
   * embedded font carries only the glyphs the document already used, so a `č`
   * added to a document that never had one has nowhere to come from.
   */
  encode(char: string): number | null;
  /** Why the font cannot be measured; `null` when all is well. */
  unsupported: string | null;
}

/**
 * Reads the `/ToUnicode` CMap — the only reliable route from a code to a letter.
 *
 * The format resembles PostScript, so it is scanned with the same lexer as the
 * content stream. The destinations are UTF-16BE strings, because one code is
 * allowed to yield several characters (ligatures).
 */
function parseToUnicode(bytes: Uint8Array): Map<number, string> {
  const map = new Map<number, string>();
  const tokens = tokenize(bytes);

  const asCode = (token: Token | undefined): number | null => {
    if (token?.kind !== 'string') return null;
    let value = 0;
    for (const byte of token.bytes) value = value * 256 + byte;
    return value;
  };
  const asText = (token: Token | undefined): string | null => {
    if (token?.kind !== 'string') return null;
    let out = '';
    for (let i = 0; i + 1 < token.bytes.length; i += 2) {
      out += String.fromCharCode((token.bytes[i]! << 8) | token.bytes[i + 1]!);
    }
    return out;
  };

  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.kind !== 'operator') continue;

    if (token.value === 'beginbfchar') {
      for (let k = i + 1; k + 1 < tokens.length; k += 2) {
        if (tokens[k]!.kind === 'operator') break;
        const code = asCode(tokens[k]);
        const text = asText(tokens[k + 1]);
        if (code !== null && text !== null) map.set(code, text);
      }
      continue;
    }

    if (token.value === 'beginbfrange') {
      let k = i + 1;
      while (k < tokens.length && tokens[k]!.kind !== 'operator') {
        const low = asCode(tokens[k]);
        const high = asCode(tokens[k + 1]);
        const third = tokens[k + 2];
        if (low === null || high === null || !third) break;

        if (third.kind === 'array-open') {
          // The form `<lo> <hi> [<d1> <d2> …]`: one destination per code.
          let index = 0;
          let at = k + 3;
          while (at < tokens.length && tokens[at]!.kind !== 'array-close') {
            const text = asText(tokens[at]);
            if (text !== null) map.set(low + index, text);
            index++;
            at++;
          }
          k = at + 1;
          continue;
        }

        const start = asText(third);
        if (start === null) break;
        // The form `<lo> <hi> <start>`: the last character of the destination increments.
        const prefix = start.slice(0, -1);
        const last = start.charCodeAt(start.length - 1);
        for (let code = low; code <= high && code - low <= 65535; code++) {
          map.set(code, prefix + String.fromCharCode(last + (code - low)));
        }
        k += 3;
      }
    }
  }

  return map;
}

function readToUnicode(font: PDFDict): Map<number, string> | null {
  const stream = font.lookup(PDFName.of('ToUnicode'));
  if (!(stream instanceof PDFRawStream)) return null;
  try {
    return parseToUnicode(decoded(stream));
  } catch {
    return null;
  }
}

function numberAt(array: PDFArray | undefined, index: number): number | undefined {
  const value = array?.lookup(index);
  return value instanceof PDFNumber ? value.asNumber() : undefined;
}

function simpleWidths(font: PDFDict): ((code: number) => number) | null {
  const widths = font.lookup(PDFName.of('Widths'));
  const firstChar = font.lookup(PDFName.of('FirstChar'));
  if (!(widths instanceof PDFArray) || !(firstChar instanceof PDFNumber)) return null;

  const first = firstChar.asNumber();
  const missing = (() => {
    const descriptor = font.lookup(PDFName.of('FontDescriptor'));
    const value =
      descriptor instanceof PDFDict ? descriptor.lookup(PDFName.of('MissingWidth')) : undefined;
    return value instanceof PDFNumber ? value.asNumber() : 0;
  })();

  return (code) => numberAt(widths, code - first) ?? missing;
}

/**
 * The widths of a composite font from the `/W` array.
 *
 * The format is twofold: `c [w1 w2 …]` enumerates consecutive codes, while
 * `c1 c2 w` gives one width to a whole range. Both are supported, because in
 * practice they turn up mixed within one file.
 */
function compositeWidths(descendant: PDFDict): (code: number) => number {
  const defaultWidth = (() => {
    const dw = descendant.lookup(PDFName.of('DW'));
    return dw instanceof PDFNumber ? dw.asNumber() : 1000;
  })();

  const table = new Map<number, number>();
  const w = descendant.lookup(PDFName.of('W'));

  if (w instanceof PDFArray) {
    let i = 0;
    while (i < w.size()) {
      const start = numberAt(w, i);
      const next = w.lookup(i + 1);
      if (start === undefined) break;

      if (next instanceof PDFArray) {
        for (let k = 0; k < next.size(); k++) {
          const width = numberAt(next, k);
          if (width !== undefined) table.set(start + k, width);
        }
        i += 2;
        continue;
      }

      const end = numberAt(w, i + 1);
      const width = numberAt(w, i + 2);
      if (end === undefined || width === undefined) break;
      // The range can be enormous in CJK fonts; the rule is kept, not every code.
      if (end - start <= 65535) {
        for (let code = start; code <= end; code++) table.set(code, width);
      }
      i += 3;
    }
  }

  return (code) => table.get(code) ?? defaultWidth;
}

/**
 * Whether the glyphs travel with the document.
 *
 * It decides whether a code may be trusted without `/ToUnicode`. A font that is
 * only named is drawn from the reader's own copy, so the whole standard encoding
 * is there to write with. An embedded one is usually a subset — the code for `Q`
 * is in the table whether or not the document ever drew a `Q`, and writing it
 * would produce a blank.
 */
function isEmbedded(font: PDFDict): boolean {
  const descendants = font.lookup(PDFName.of('DescendantFonts'));
  const inner = descendants instanceof PDFArray ? descendants.lookup(0) : undefined;
  const descriptor = (inner instanceof PDFDict ? inner : font).lookup(PDFName.of('FontDescriptor'));
  if (!(descriptor instanceof PDFDict)) return false;
  return ['FontFile', 'FontFile2', 'FontFile3'].some(
    (key) => descriptor.get(PDFName.of(key)) !== undefined,
  );
}

/** Whether the font has its own code mapping, which would shift the widths table. */
function hasDifferences(font: PDFDict): boolean {
  const encoding = font.lookup(PDFName.of('Encoding'));
  return encoding instanceof PDFDict && !!encoding.get(PDFName.of('Differences'));
}

/** Reads `/Font` out of the page resources and turns it into measurable descriptions. */
export function readFonts(
  resources: PDFDict | undefined,
  standard?: StandardWidths,
): Map<string, FontInfo> {
  const out = new Map<string, FontInfo>();
  const fonts = resources?.lookup(PDFName.of('Font'));
  if (!(fonts instanceof PDFDict)) return out;

  for (const [key] of fonts.entries()) {
    const name = key.asString().replace(/^\//, '');
    const font = fonts.lookup(key);

    /** Fills in the shared fields so every branch does not repeat them. */
    const describe = (partial: Omit<FontInfo, 'name' | 'baseFont' | 'decode' | 'encode'>): FontInfo => {
      const raw = font instanceof PDFDict ? font.lookup(PDFName.of('BaseFont')) : undefined;
      const baseFont = (raw instanceof PDFName ? raw.asString() : '')
        .replace(/^\//, '')
        .replace(/^[A-Z]{6}\+/, '');

      const toUnicode = font instanceof PDFDict ? readToUnicode(font) : null;
      const winAnsi = !partial.twoByte && font instanceof PDFDict && !hasDifferences(font);
      const embedded = font instanceof PDFDict && isEmbedded(font);

      /*
       * Built on first use and kept: retyping asks for it once per character
       * typed, and a `/ToUnicode` map of a large font runs to thousands of
       * entries. The lowest code wins where two draw the same letter — either
       * would do, and picking deterministically keeps the output reproducible.
       */
      let reverse: Map<string, number> | null = null;
      const reverseMap = (): Map<string, number> => {
        if (reverse) return reverse;
        reverse = new Map();
        if (toUnicode) {
          for (const [code, text] of toUnicode) {
            if (!reverse.has(text)) reverse.set(text, code);
          }
        } else if (winAnsi && !embedded) {
          for (let code = 0; code < 256; code++) {
            const cp = winAnsiCodePoint(code);
            if (cp === null) continue;
            const char = String.fromCodePoint(cp);
            if (!reverse.has(char)) reverse.set(char, code);
          }
        }
        return reverse;
      };

      return {
        ...partial,
        name,
        baseFont,
        decode: (code) => {
          const mapped = toUnicode?.get(code);
          if (mapped !== undefined) return mapped;
          /*
           * Without `/ToUnicode` the only honest footing is the standard encoding
           * of a single-byte font. A composite font with Identity encoding gives
           * a glyph number inside the font, which says nothing about the letter.
           */
          if (!winAnsi) return null;
          const cp = winAnsiCodePoint(code);
          return cp === null ? null : String.fromCodePoint(cp);
        },
        /* A font we cannot measure must not be written with either: the codes
           would be right and every advance wrong. */
        encode: (char) => (partial.unsupported ? null : reverseMap().get(char) ?? null),
      };
    };

    if (!(font instanceof PDFDict)) {
      out.set(
        name,
        describe({ twoByte: false, widthOf: () => 0, unsupported: 'the font cannot be read' }),
      );
      continue;
    }

    const subtype = font.lookup(PDFName.of('Subtype'));
    const kind = subtype instanceof PDFName ? subtype.asString() : '';

    if (kind === '/Type3') {
      // The glyphs are content streams of their own; their width depends on the
      // font matrix and cannot be read out of a table.
      out.set(name, describe({ twoByte: false, widthOf: () => 0, unsupported: 'Type3 font' }));
      continue;
    }

    if (kind === '/Type0') {
      const encoding = font.lookup(PDFName.of('Encoding'));
      const encodingName = encoding instanceof PDFName ? encoding.asString() : '';
      // Identity-V runs down the page, and everything here measures across it.
      if (encodingName !== '/Identity-H') {
        // An embedded CMap would need a parser of its own to know how many bytes
        // make up one code.
        out.set(
          name,
          describe({
            twoByte: true,
            widthOf: () => 0,
            unsupported: `the ${encodingName || 'unnamed'} encoding`,
          }),
        );
        continue;
      }

      const descendants = font.lookup(PDFName.of('DescendantFonts'));
      const descendant =
        descendants instanceof PDFArray ? descendants.lookup(0) : undefined;
      if (!(descendant instanceof PDFDict)) {
        out.set(
          name,
          describe({ twoByte: true, widthOf: () => 0, unsupported: 'no DescendantFonts' }),
        );
        continue;
      }

      out.set(
        name,
        describe({ twoByte: true, widthOf: compositeWidths(descendant), unsupported: null }),
      );
      continue;
    }

    const widths = simpleWidths(font);
    if (widths) {
      out.set(name, describe({ twoByte: false, widthOf: widths, unsupported: null }));
      continue;
    }

    /*
     * The standard fourteen fonts are allowed to omit `/Widths` — the metrics are
     * agreed. `standardWidths` knows them for Helvetica and Courier; for the rest
     * we admit we do not know.
     */
    const baseFont = font.lookup(PDFName.of('BaseFont'));
    const baseName = baseFont instanceof PDFName ? baseFont.asString() : '';

    if (hasDifferences(font)) {
      out.set(
        name,
        describe({
          twoByte: false,
          widthOf: () => 0,
          unsupported: 'a custom code mapping without a widths table',
        }),
      );
      continue;
    }

    const probe = standard?.widthOf(baseName, 0x41);
    if (standard && probe !== null && probe !== undefined) {
      out.set(
        name,
        describe({
          twoByte: false,
          widthOf: (code) => standard.widthOf(baseName, code) ?? 0,
          unsupported: null,
        }),
      );
      continue;
    }

    out.set(
      name,
      describe({
        twoByte: false,
        widthOf: () => 0,
        unsupported: `${baseName || 'font'} without a widths table`,
      }),
    );
  }

  return out;
}

/* ── walking the text ────────────────────────────────────────────────── */

export interface Glyph {
  /** The glyph code; one or two bytes depending on the font. */
  code: number;
  bytes: Uint8Array;
  /** The bounding rectangle in the page's user space. */
  box: Rect;
  /** The advance this glyph contributes, in text space. */
  advance: number;
}

/**
 * A marked-content sequence the text stands in — `BDC … EMC`.
 *
 * It can carry the words a second time, as the text a reader copies in place of
 * the glyphs, so whoever removes the glyphs has to know about it.
 */
export interface MarkedContent {
  /** The range of the properties written in the stream, or null when they are in the resources. */
  inline: { start: number; end: number } | null;
  /** The properties kept in the page's resources. */
  shared: PDFDict | null;
  /** The number the structure tree knows this content by. */
  mcid: number | null;
  /** Properties of a shape this does not rewrite: a page with one is not changed. */
  malformed?: true;
}

/** The marked content open at some point: the innermost, and what it stands in. A
 *  chain and not a list, so that a page which opens ten thousand of them does not
 *  carry ten thousand at every operator. */
export interface OpenMark {
  mark: MarkedContent;
  above: OpenMark | null;
}

export interface TextOperation {
  /** Raspon bajtova cijele naredbe, s operandima. */
  start: number;
  end: number;
  operator: 'Tj' | 'TJ' | "'" | '"';
  /** The parts of the operator in order: glyph strings and the numeric offsets from `TJ`. */
  parts: ({ kind: 'glyphs'; glyphs: Glyph[] } | { kind: 'adjust'; value: number })[];
  /** The text state at the time of the operator — needed when rewriting. */
  fontSize: number;
  charSpacing: number;
  wordSpacing: number;
  horizontalScale: number;
  /** The `'` and `"` operators carry a move to a new line inside them. */
  leading: number;

  /** The marked content the operator stands in, the innermost first. */
  marks: OpenMark | null;

  font: FontInfo;
  /** 0 = fill, 3 = invisible (an OCR layer), the rest are strokes. */
  renderMode: number;
  /** The fill colour, or `null` when the colour space is not recognised. */
  fill: Rgb | null;
  /**
   * The font size as actually seen on the page — `Tf` multiplied by everything
   * the matrices piled on top of it.
   */
  effectiveSize: number;
  /** The baseline start of the first glyph, in user space. */
  origin: { x: number; y: number };
  /**
   * Whether the text sits horizontally and undistorted.
   *
   * Rotated or skewed text can be removed but not rewritten: our text boxes stand
   * upright, so a replacement would sit crooked.
   */
  axisAligned: boolean;
}

/** The operator's text, or `null` if the codes cannot be turned into letters. */
export function textOf(operation: TextOperation): string | null {
  let out = '';
  for (const part of operation.parts) {
    if (part.kind !== 'glyphs') continue;
    for (const glyph of part.glyphs) {
      const decoded = operation.font.decode(glyph.code);
      if (decoded === null) return null;
      out += decoded;
    }
  }
  return out;
}

/** The bounding rectangle of all the operator's glyphs. */
export function boundsOfOperation(operation: TextOperation): Rect | null {
  const boxes = operation.parts
    .filter((part) => part.kind === 'glyphs')
    .flatMap((part) => part.glyphs.map((glyph) => glyph.box));
  if (boxes.length === 0) return null;

  const x = Math.min(...boxes.map((b) => b.x));
  const y = Math.min(...boxes.map((b) => b.y));
  return {
    x,
    y,
    width: Math.max(...boxes.map((b) => b.x + b.width)) - x,
    height: Math.max(...boxes.map((b) => b.y + b.height)) - y,
  };
}

/** Why a page is not safe to modify. */
export interface Obstacle {
  reason: string;
  /** The position it refers to, when that is known. */
  box?: Rect;
}

export interface PageContent {
  bytes: Uint8Array;
  operations: TextOperation[];
  obstacles: Obstacle[];
  /** Marked points (`DP`): properties with no content under them. */
  points: MarkedContent[];
  /** The fonts that were chosen when something else was drawn, which can go on writing in them. */
  lent: Map<PDFRawStream, Set<string>>;
}

interface State {
  ctm: Matrix;
  font: FontInfo | null;
  fontSize: number;
  charSpacing: number;
  wordSpacing: number;
  horizontalScale: number;
  leading: number;
  rise: number;
  renderMode: number;
  fill: Rgb | null;
  /** The name of the colour space set by `cs`; needed to interpret `sc`/`scn`. */
  fillSpace: string;
}

/** Converts colour operands to RGB, or `null` when the space is not recognised. */
function colorFrom(operator: string, values: number[], space: string): Rgb | null {
  const clamp = (v: number) => Math.min(1, Math.max(0, v));

  const fromCount = (count: number): Rgb | null => {
    if (count === 1) {
      const g = clamp(values[0] ?? 0);
      return [g, g, g];
    }
    if (count === 3) return [clamp(values[0] ?? 0), clamp(values[1] ?? 0), clamp(values[2] ?? 0)];
    if (count === 4) {
      // CMYK → RGB, by a simple conversion; a colour profile plays no part here.
      const [c = 0, m = 0, y = 0, k = 0] = values;
      return [clamp((1 - c) * (1 - k)), clamp((1 - m) * (1 - k)), clamp((1 - y) * (1 - k))];
    }
    return null;
  };

  switch (operator) {
    case 'g':
      return fromCount(1);
    case 'rg':
      return fromCount(3);
    case 'k':
      return fromCount(4);
    case 'sc':
    case 'scn': {
      // Named spaces (ICC, Separation, Pattern) need interpreting of their own;
      // guessing by operand count would give the wrong colour without a single
      // sign of warning, so we would rather admit we do not know.
      const device =
        space === '/DeviceGray' || space === '/DeviceRGB' || space === '/DeviceCMYK';
      return device ? fromCount(values.length) : null;
    }
    default:
      return null;
  }
}

function cloneState(state: State): State {
  return { ...state };
}

/** The glyph height above and below the baseline, in em units. */
const ASCENT = 0.78;
const DESCENT = -0.22;

function glyphsFrom(
  bytes: Uint8Array,
  font: FontInfo,
  state: State,
  tm: Matrix,
): { glyphs: Glyph[]; tm: Matrix } {
  const glyphs: Glyph[] = [];
  const step = font.twoByte ? 2 : 1;
  let matrix = tm;

  for (let i = 0; i + step <= bytes.length; i += step) {
    const code = step === 2 ? (bytes[i]! << 8) | bytes[i + 1]! : bytes[i]!;
    const width = font.widthOf(code) / 1000;

    const trm = multiply(
      [state.fontSize * state.horizontalScale, 0, 0, state.fontSize, 0, state.rise],
      multiply(matrix, state.ctm),
    );

    const [x0, y0] = apply(trm, 0, DESCENT);
    const [x1, y1] = apply(trm, width, ASCENT);

    // Rotated text yields its corners in any order.
    const box: Rect = {
      x: Math.min(x0, x1),
      y: Math.min(y0, y1),
      width: Math.abs(x1 - x0),
      height: Math.abs(y1 - y0),
    };

    const isSpace = step === 1 && code === 32;
    const advance =
      (width * state.fontSize + state.charSpacing + (isSpace ? state.wordSpacing : 0)) *
      state.horizontalScale;

    glyphs.push({ code, bytes: bytes.slice(i, i + step), box, advance });
    matrix = multiply([1, 0, 0, 1, advance, 0], matrix);
  }

  return { glyphs, tm: matrix };
}

/**
 * Walks the content stream and returns every operator that draws text, with the
 * position of each glyph.
 *
 * Obstacles are collected along the way: a font that cannot be measured, Type3
 * glyphs and Form XObjects that may contain text of their own. The caller decides
 * what to do with them, but cannot pretend they are not there.
 */
/**
 * The page's content, or nothing — for callers that cannot survive an exception.
 *
 * `readPageContent` throws when the content stream itself will not decode. That
 * happens in the wild: a file written by something that got the compression
 * header wrong, or repaired by a tool that left a stream behind. pdf.js is
 * tolerant enough to draw such a page, so it sits on screen looking perfectly
 * ordinary while nothing here can reach its glyphs — five files in one folder of
 * four hundred real PDFs.
 *
 * Every caller has its own way of saying *not this page*: a redaction refuses
 * it, a preview reports it as an obstacle, a click finds no line to retype.
 * None of them has a way of surviving an exception thrown from underneath, and
 * an exception in the save path costs the person the annotations they made as
 * well. So the failure is handed back as an absence, and each caller says what
 * it means in its own words.
 *
 * Deliberately **not** an empty page: for redaction, "no text here" reads as
 * success, and answering that about a page whose text could not be read is the
 * one answer that must never be given.
 */
export function pageContentOrNothing(page: PDFPage, standard?: StandardWidths): PageContent | null {
  try {
    return readPageContent(page, standard);
  } catch {
    return null;
  }
}

export function readPageContent(page: PDFPage, standard?: StandardWidths): PageContent {
  const bytes = contentsOf(page);
  const fonts = readFonts(page.node.Resources(), standard);

  const tokens = tokenize(bytes);
  const operations: TextOperation[] = [];
  const obstacles: Obstacle[] = [];
  const seenUnsupported = new Set<string>();

  let state: State = {
    ctm: IDENTITY,
    font: null,
    fontSize: 0,
    charSpacing: 0,
    wordSpacing: 0,
    horizontalScale: 1,
    leading: 0,
    rise: 0,
    renderMode: 0,
    // PDF starts from a black fill in DeviceGray.
    fill: [0, 0, 0],
    fillSpace: '/DeviceGray',
  };
  const stack: State[] = [];

  const properties = page.node.Resources()?.lookup(PDFName.of('Properties'));
  /** The innermost sequence open now, and what it was before each one opened. */
  let mark: OpenMark | null = null;
  const opened: (OpenMark | null)[] = [];
  const points: MarkedContent[] = [];
  const lent = new Map<PDFRawStream, Set<string>>();
  const lend = (to: PDFObject | undefined) => {
    if (!(to instanceof PDFRawStream) || !state.font) return;
    const fonts = lent.get(to) ?? new Set<string>();
    lent.set(to, fonts.add(state.font.name));
  };

  let tm: Matrix = IDENTITY;
  let tlm: Matrix = IDENTITY;

  /** Operandi skupljeni od zadnjeg operatora. */
  let operands: Token[] = [];
  /** Where the current operator begins — the first operand, or the operator itself. */
  let operandStart = 0;

  /* What cannot be read for certain stops a deletion and is not guessed at: an
     operator in the middle of a list, one that does not exist or one with operands
     that are not its own is the reader out of step with the page, and from there on
     the text it finds is not the text that is drawn. */
  let depth = 0;
  let outOfStep = false;
  let inText = false;
  let neverChosen = false;
  const drawn = new Map<unknown, boolean>();
  const withText = (object: PDFObject | undefined): boolean => {
    let answer = drawn.get(object);
    if (answer === undefined) drawn.set(object, (answer = mayDrawText(object)));
    return answer;
  };
  if (!imagesEndOnce(bytes, tokens)) obstacles.push({ reason: 'an inline image whose end is not certain' });

  /** What an operator called for by name. One that is there and is not to be had is an obstacle. */
  const called = (kind: string): PDFObject | undefined => {
    const word = operands.find((o) => o.kind === 'name');
    if (word?.kind !== 'name') return undefined;
    const list = page.node.Resources()?.lookup(PDFName.of(kind));
    const key = named(word.value);
    const object = list instanceof PDFDict ? list.lookup(key) : list;
    if (isUnreadable(object) || (list instanceof PDFDict && list.has(key) && !object)) {
      obstacles.push({ reason: `${word.value}: a part of the page that cannot be read` });
      return undefined;
    }
    return list instanceof PDFDict ? object : undefined;
  };

  const numbers = () => operands.filter((o) => o.kind === 'number').map((o) => o.value);

  for (const token of tokens) {
    if (token.kind !== 'operator') {
      if (token.kind === 'array-open' || token.kind === 'dict-open') depth++;
      else if (token.kind === 'array-close' || token.kind === 'dict-close') depth--;
      else if (token.kind === 'string' && token.unclosed) outOfStep = true;
      if (operands.length === 0) operandStart = token.start;
      operands.push(token);
      continue;
    }

    if (depth !== 0) outOfStep = true;
    depth = 0;

    const op = token.value;
    if (!inStep(op, operands)) outOfStep = true;
    const start = operands.length > 0 ? operandStart : token.start;
    const values = numbers();

    switch (op) {
      /* Not allowed inside a text object, and where it is done all the same readers
         do not agree whether the place in the line comes back as well. */
      case 'q':
        if (inText) outOfStep = true;
        stack.push(cloneState(state));
        break;
      case 'Q': {
        if (inText) outOfStep = true;
        const previous = stack.pop();
        if (previous) state = previous;
        break;
      }
      case 'cm':
        if (values.length >= 6) {
          state.ctm = multiply(values.slice(-6) as Matrix, state.ctm);
        }
        break;

      case 'BMC':
        opened.push(mark);
        break;
      case 'BDC':
        opened.push(mark);
        mark = { mark: markFrom(operands, properties), above: mark };
        break;
      case 'EMC':
        mark = opened.pop() ?? null;
        break;
      case 'DP':
        points.push(markFrom(operands, properties));
        break;

      case 'gs': {
        /* A graphics state can choose a font as well, and nothing here follows it. */
        const chosen = called('ExtGState');
        if (chosen instanceof PDFDict && chosen.has(PDFName.of('Font'))) {
          obstacles.push({ reason: 'a font chosen through the graphics state' });
        }
        const mask = chosen instanceof PDFDict ? chosen.lookup(PDFName.of('SMask')) : null;
        if (mask instanceof PDFDict && withText(mask.lookup(PDFName.of('G')))) {
          obstacles.push({ reason: 'a mask with text in it' });
        }
        break;
      }

      case 'BT':
        inText = true;
        tm = IDENTITY;
        tlm = IDENTITY;
        break;
      case 'ET':
        inText = false;
        break;

      case 'Tf': {
        const name = operands.find((o) => o.kind === 'name');
        state.fontSize = values[values.length - 1] ?? state.fontSize;
        state.font = name && name.kind === 'name' ? (fonts.get(name.value) ?? null) : null;
        if (state.font?.unsupported && !seenUnsupported.has(state.font.name)) {
          seenUnsupported.add(state.font.name);
          obstacles.push({ reason: `${state.font.name}: ${state.font.unsupported}` });
        }
        if (!state.font && name?.kind === 'name' && !seenUnsupported.has(name.value)) {
          seenUnsupported.add(name.value);
          obstacles.push({ reason: `${name.value}: the font is not in the page resources` });
        }
        break;
      }
      case 'Tc':
        state.charSpacing = values[0] ?? state.charSpacing;
        break;
      case 'Tw':
        state.wordSpacing = values[0] ?? state.wordSpacing;
        break;
      case 'Tz':
        state.horizontalScale = (values[0] ?? 100) / 100;
        break;
      case 'TL':
        state.leading = values[0] ?? state.leading;
        break;
      case 'Ts':
        state.rise = values[0] ?? state.rise;
        break;
      case 'Tr':
        state.renderMode = values[0] ?? state.renderMode;
        break;

      case 'cs': {
        const space = operands.find((o) => o.kind === 'name');
        state.fillSpace = space?.kind === 'name' ? `/${space.value}` : '';
        // A new colour space clears the old value, as the spec requires.
        state.fill = state.fillSpace === '/Pattern' ? null : [0, 0, 0];
        break;
      }
      case 'SCN':
        if (withText(called('Pattern'))) obstacles.push({ reason: 'a pattern with text in it' });
        break;
      case 'g':
      case 'rg':
      case 'k':
      case 'sc':
      case 'scn':
        if (op === 'scn' && withText(called('Pattern'))) obstacles.push({ reason: 'a pattern with text in it' });
        state.fill = colorFrom(op, values, state.fillSpace);
        if (op === 'g') state.fillSpace = '/DeviceGray';
        if (op === 'rg') state.fillSpace = '/DeviceRGB';
        if (op === 'k') state.fillSpace = '/DeviceCMYK';
        break;

      case 'Td':
        if (values.length >= 2) {
          tlm = multiply([1, 0, 0, 1, values[0]!, values[1]!], tlm);
          tm = tlm;
        }
        break;
      case 'TD':
        if (values.length >= 2) {
          state.leading = -values[1]!;
          tlm = multiply([1, 0, 0, 1, values[0]!, values[1]!], tlm);
          tm = tlm;
        }
        break;
      case 'Tm':
        if (values.length >= 6) {
          tlm = values.slice(-6) as Matrix;
          tm = tlm;
        }
        break;
      case 'T*':
        tlm = multiply([1, 0, 0, 1, 0, -state.leading], tlm);
        tm = tlm;
        break;

      case 'Do': {
        const name = operands.find((o) => o.kind === 'name');
        const target = called('XObject');
        const dict = target instanceof PDFRawStream ? target.dict : undefined;
        const subtype = dict?.lookup(PDFName.of('Subtype'));
        if (name?.kind === 'name' && dict && subtype instanceof PDFName && subtype.asString() === '/Form') {
          lend(target);
          obstacles.push({
            reason: `Form XObject ${name.value} — the text inside cannot be seen from here`,
            box: formBox(dict, state.ctm),
          });
        }
        break;
      }

      case 'Tj':
      case 'TJ':
      case "'":
      case '"': {
        if (op === "'" || op === '"') {
          if (op === '"' && values.length >= 2) {
            state.wordSpacing = values[0]!;
            state.charSpacing = values[1]!;
          }
          tlm = multiply([1, 0, 0, 1, 0, -state.leading], tlm);
          tm = tlm;
        }

        const font = state.font;
        if (!font && !neverChosen) {
          neverChosen = true;
          // One that was chosen and is not in the resources has been told of already.
          if (seenUnsupported.size === 0) obstacles.push({ reason: 'text in a font that was never chosen' });
        }
        if (!font || font.unsupported) {
          // Without metrics there is no telling where the glyphs are; the obstacle is already recorded.
          break;
        }

        /* The matrix before the glyphs advance the text — this is where the line starts. */
        const trm = multiply(
          [state.fontSize * state.horizontalScale, 0, 0, state.fontSize, 0, state.rise],
          multiply(tm, state.ctm),
        );

        const parts: TextOperation['parts'] = [];

        if (op === 'TJ') {
          const array = operands.filter((o) => o.kind === 'string' || o.kind === 'number');
          for (const item of array) {
            if (item.kind === 'string') {
              const result = glyphsFrom(item.bytes, font, state, tm);
              tm = result.tm;
              parts.push({ kind: 'glyphs', glyphs: result.glyphs });
            } else if (item.kind === 'number') {
              const shift = (-item.value / 1000) * state.fontSize * state.horizontalScale;
              tm = multiply([1, 0, 0, 1, shift, 0], tm);
              parts.push({ kind: 'adjust', value: item.value });
            }
          }
        } else {
          const text = operands.find((o) => o.kind === 'string');
          if (text?.kind === 'string') {
            const result = glyphsFrom(text.bytes, font, state, tm);
            tm = result.tm;
            parts.push({ kind: 'glyphs', glyphs: result.glyphs });
          }
        }

        operations.push({
          start,
          end: token.end,
          operator: op,
          parts,
          fontSize: state.fontSize,
          charSpacing: state.charSpacing,
          wordSpacing: state.wordSpacing,
          horizontalScale: state.horizontalScale,
          leading: state.leading,
          marks: mark,
          font,
          renderMode: state.renderMode,
          fill: state.fill,
          effectiveSize: Math.hypot(trm[2], trm[3]),
          origin: { x: trm[4], y: trm[5] },
          axisAligned:
            Math.abs(trm[1]) < 1e-6 && Math.abs(trm[2]) < 1e-6 && trm[0] > 0 && trm[3] > 0,
        });
        break;
      }

      default:
        break;
    }

    operands = [];
  }

  if (outOfStep || depth !== 0) obstacles.push({ reason: 'the page is written in a way that cannot be followed' });

  return { bytes, operations, obstacles, points, lent };
}

/**
 * Whether something is there that pdf-lib could not make out. Another reader may,
 * and draws what it finds in it — so this is never the same as nothing being there.
 */
const isUnreadable = (object: PDFObject | undefined): boolean =>
  object !== undefined && object !== PDFNull && !(object instanceof PDFDict || object instanceof PDFRawStream);

/**
 * Whether a form writes in the font of whoever draws it: before it has chosen one, or
 * again after what it chose was taken back. So can what it draws in turn.
 */
export function writesInTheGiven(form: PDFRawStream): boolean {
  const seen = new Set<PDFObject>();
  const stack: PDFRawStream[] = [form];
  while (stack.length > 0) {
    const stream = stack.pop()!;
    if (seen.has(stream)) continue;
    seen.add(stream);
    let tokens: Token[];
    try {
      tokens = tokenize(decoded(stream));
    } catch {
      return true;
    }
    const resources = stream.dict.lookup(PDFName.of('Resources'));
    const list = resources instanceof PDFDict ? resources.lookup(PDFName.of('XObject')) : undefined;
    let chosen = false;
    const before: boolean[] = [];
    for (const [i, token] of tokens.entries()) {
      if (token.kind !== 'operator') continue;
      if (token.value === 'Tf') chosen = true;
      else if (token.value === 'q') before.push(chosen);
      else if (token.value === 'Q') chosen = before.pop() ?? chosen;
      if (chosen) continue;
      if (['Tj', 'TJ', "'", '"'].includes(token.value)) return true;
      if (token.value !== 'Do') continue;
      // With the resources of somebody else, and which those are is not looked for.
      if (!(list instanceof PDFDict)) return true;
      const word = tokens[i - 1];
      const target = word?.kind === 'name' ? list.lookup(named(word.value)) : undefined;
      if (target instanceof PDFRawStream && target.dict.lookup(PDFName.of('Subtype')) !== PDFName.of('Image')) stack.push(target);
    }
  }
  return false;
}

/**
 * Whether a stream drawn from somewhere else — a pattern, a mask, what an
 * annotation looks like — could draw text, itself or through what it draws in turn.
 *
 * Not read but looked through for the letters of the operators: they can be written
 * in one way only, so where they are not, no text is. Where they are it may still be
 * the bytes of a picture, and that is taken for text as well.
 *
 * What cannot be made out could draw anything. So could what is drawn with the
 * resources of somebody else: which of them it calls for is not looked for.
 */
export function mayDrawText(start: PDFObject | undefined): boolean {
  const seen = new Set<PDFObject>();
  const stack: (PDFObject | undefined)[] = [start];
  while (stack.length > 0) {
    const stream = stack.pop();
    if (isUnreadable(stream)) return true;
    if (!(stream instanceof PDFRawStream) || seen.has(stream)) continue;
    seen.add(stream);

    let written: string;
    try {
      written = new TextDecoder('latin1').decode(decoded(stream));
    } catch {
      return true;
    }
    if (/T[jJ]|['"]/.test(written)) return true;

    const resources = stream.dict.lookup(PDFName.of('Resources'));
    if (isUnreadable(resources)) return true;
    if (!(resources instanceof PDFDict) && /Do|scn|SCN|gs/.test(written)) return true;
    const kept = (kind: string): (PDFObject | undefined)[] => {
      const list = resources instanceof PDFDict ? resources.lookup(PDFName.of(kind)) : undefined;
      // A list that cannot be made out is handed on as one thing that cannot.
      return list instanceof PDFDict ? list.keys().map((key) => list.lookup(key)) : [list];
    };
    for (const object of kept('XObject')) {
      const picture = object instanceof PDFRawStream && String(object.dict.lookup(PDFName.of('Subtype'))) !== '/Form';
      if (!picture) stack.push(object);
    }
    for (const pattern of kept('Pattern')) stack.push(pattern);
    for (const state of kept('ExtGState')) {
      if (isUnreadable(state)) return true;
      const mask = state instanceof PDFDict ? state.lookup(PDFName.of('SMask')) : null;
      if (mask instanceof PDFDict) stack.push(mask.lookup(PDFName.of('G')));
    }
  }
  return false;
}

/** The properties a `BDC` was given: a dictionary on the spot, or the name of one in the resources. */
function markFrom(operands: Token[], properties: unknown): MarkedContent {
  const first = operands.find((o) => o.kind === 'dict-open');
  if (first) {
    /* A tag and then the dictionary, ending where the operands do. A dictionary
       inside an array before it had its range run over the array's end, and the
       page drew nothing after a retype (the review of card 720). */
    const malformed = { inline: null, shared: null, mcid: null, malformed: true } as const;
    if (operands[0]?.kind !== 'name' || operands[1] !== first) return malformed;
    let mcid: number | null = null;
    let depth = 0;
    let end = -1;
    for (let i = 1; i < operands.length && end < 0; i++) {
      const token = operands[i]!;
      if (token.kind === 'dict-open' || token.kind === 'array-open') depth++;
      else if (token.kind === 'dict-close' || token.kind === 'array-close') {
        if (--depth === 0) end = i;
      } else if (token.kind === 'name' && token.value === 'MCID' && depth === 1) {
        const value = operands[i + 1];
        // Written back as a number: one no number can be written as is no MCID this keeps.
        if (value?.kind === 'number') {
          if (!Number.isSafeInteger(value.value) || value.value < 0) return malformed;
          mcid = value.value;
        }
      }
    }
    if (end !== operands.length - 1) return malformed;
    return { inline: { start: first.start, end: operands[end]!.end }, shared: null, mcid };
  }

  const names = operands.filter((o) => o.kind === 'name');
  const called = names.length > 1 ? names[names.length - 1]! : null;
  const dict =
    called?.kind === 'name' && properties instanceof PDFDict ? properties.lookup(named(called.value)) : null;
  const shared = dict instanceof PDFDict ? dict : null;
  const mcid = shared?.lookup(PDFName.of('MCID'));
  return { inline: null, shared, mcid: mcid instanceof PDFNumber ? mcid.asNumber() : null };
}

function formBox(dict: PDFDict, ctm: Matrix): Rect | undefined {
  const bbox = dict.lookup(PDFName.of('BBox'));
  if (!(bbox instanceof PDFArray) || bbox.size() < 4) return undefined;

  const matrixValue = dict.lookup(PDFName.of('Matrix'));
  const local: Matrix =
    matrixValue instanceof PDFArray && matrixValue.size() >= 6
      ? ([0, 1, 2, 3, 4, 5].map((i) => numberAt(matrixValue, i) ?? 0) as Matrix)
      : IDENTITY;

  const full = multiply(local, ctm);
  const corners = [
    [numberAt(bbox, 0) ?? 0, numberAt(bbox, 1) ?? 0],
    [numberAt(bbox, 2) ?? 0, numberAt(bbox, 1) ?? 0],
    [numberAt(bbox, 2) ?? 0, numberAt(bbox, 3) ?? 0],
    [numberAt(bbox, 0) ?? 0, numberAt(bbox, 3) ?? 0],
  ].map(([x, y]) => apply(full, x!, y!));

  const xs = corners.map((c) => c[0]);
  const ys = corners.map((c) => c[1]);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

/**
 * The bytes of a page's content stream — and an error where a part of it cannot be
 * had. Read as empty it would be a page with less on it than is drawn.
 *
 * `/Contents` may also be an array of streams read as one; they are joined with a
 * newline, because an operator must not be broken across the boundary.
 */
export function contentsOf(page: PDFPage): Uint8Array {
  const contents = page.node.lookup(PDFName.of('Contents'));
  const pieces: Uint8Array[] = [];

  const push = (value: PDFObject | undefined) => {
    if (value === PDFNull) return;
    if (!(value instanceof PDFRawStream)) throw new Error('a part of the page is not a stream');
    pieces.push(decoded(value));
  };

  if (contents instanceof PDFArray) {
    for (let i = 0; i < contents.size(); i++) push(contents.lookup(i));
  } else if (page.node.has(PDFName.of('Contents'))) {
    push(contents);
  }

  if (pieces.length === 0) return new Uint8Array(0);
  if (pieces.length === 1) return pieces[0]!;

  const total = pieces.reduce((sum, piece) => sum + piece.length + 1, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const piece of pieces) {
    out.set(piece, at);
    at += piece.length;
    out[at++] = 0x0a;
  }
  return out;
}
