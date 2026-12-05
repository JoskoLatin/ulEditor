/**
 * OpenDocument — `.odt` and `.ods` — read here, not converted elsewhere.
 *
 * The plan said phase 2 would bring these in through LibreOffice running
 * headless. That is the right instrument for `.cdr` and PostScript, which hold
 * drawing models nobody else implements. It is the wrong one here: an
 * OpenDocument file is a ZIP of XML, exactly like the OOXML this package
 * already reads, and asking somebody to install a four-hundred-megabyte office
 * suite before a `.ods` will open is a larger imposition than the reader is a
 * piece of work. So the container helpers are shared with `ooxml.ts` and only
 * the vocabulary is new.
 *
 * The vocabulary is genuinely different, and in two places it is *better*, which
 * this reader takes advantage of:
 *
 * - A spreadsheet cell carries **both** the number and the text the writing
 *   program drew for it (`<text:p>`), so the grid shows exactly what LibreOffice
 *   showed, with no format code interpreted on our side at all.
 * - Empty space is written as a repeat count rather than as cells, so a sheet
 *   with three used columns says `number-columns-repeated="1021"` once. Those
 *   counts are the one thing that has to be handled carefully: taken literally
 *   they ask for a million rows of nothing.
 *
 * **Both are editable in place**: a save writes the file it came from, with only
 * what was retyped changed — the cells in [`ods-edit.ts`](./ods-edit.ts), the
 * text in [`odt-edit.ts`](./odt-edit.ts). The text took longer to arrive than
 * the cells because it needed an answer to a question a spreadsheet does not
 * ask: *is the sentence on the screen the sentence in the file?* The page is
 * built from the parsed tree and the rewrite is made against the raw bytes, and
 * nothing guarantees on its own that the two are looking at the same words. So
 * they are paired and then made to agree, letter for letter, before an edit is
 * offered — see `pairPieces`. Where they disagree the text is still read,
 * searched and shown; it is simply not offered for retyping, and the cost of a
 * disagreement is one paragraph rather than the document.
 */

import { t } from '@uleditor/i18n';

import {
  attr,
  attrNum,
  child,
  children,
  imageUrl,
  openArchive,
  readText,
  readXml,
  tag,
  tags,
  type Archive,
} from './ooxml.js';
import type { Preview, PreviewOutline } from './docx.js';
import { writeOdf } from './odf-package.js';
import {
  anchorOdtRow,
  applyOdtEdits,
  findOdtParagraphs,
  findOdtRows,
  findOdtPieces,
  lastPieceOf,
  odtAlike,
  odtDivisionRefusal,
  odtIsPlain,
  rootNamespaces,
  scannedElements,
  odtJoinRefusal,
  odtRemovalRefusal,
  odtRowRefusal,
  odtRowShape,
  odtShowsNothing,
  paragraphOf,
  readOdtStyles,
  odtMergeRefusal,
  OdtOverlap,
  odtPointedNames,
  spacesOf,
  type OdtParagraph,
  type OdtPiece,
  type OdtRow,
  type OdtStyles,
} from './odt-edit.js';
import { MOST_LINKS, linkInFormula, odfLink, type CellLink } from './sheet-links.js';
import { MAX_COLS, MAX_FORMULA_CHARS, MAX_ROWS, truncationNote, type Cell, type Merge, type Sheet, type Workbook } from './xlsx.js';

/**
 * A cell repeated with content is written out that many times; one repeated
 * empty is only a jump of the cursor. Without a cap on the first, a file that
 * says a value repeats a million times costs a million cells of memory to show
 * a wall of the same number.
 */
const MAX_REPEAT = 512;

/* ── the container ───────────────────────────────────────────────────── */

interface Opened {
  archive: Archive;
  content: Document;
  /** `styles.xml` — where the named styles and the page layout live. */
  styles: Document | null;
  body: Element;
}

function open(bytes: Uint8Array, kind: 'text' | 'spreadsheet'): Opened {
  const archive = openArchive(bytes);
  const content = readXml(archive, 'content.xml');
  if (!content) {
    throw new Error(t('The file has no `content.xml` — this is not an OpenDocument file.'));
  }

  const body = tag(content, kind);
  if (!body) {
    /* A `.ods` renamed to `.odt` is the common way to arrive here, and the
       message has to say which of the two it actually is rather than that
       something is wrong. */
    const found = tag(content, 'body')?.firstElementChild?.localName ?? '';
    throw new Error(
      found
        ? t('This OpenDocument file holds a {found}, not a {expected}.', {
            found: t(KIND_NAMES[found] ?? found),
            expected: t(KIND_NAMES[kind] ?? kind),
          })
        : t('The file has no readable OpenDocument body.'),
    );
  }

  return { archive, content, styles: readXml(archive, 'styles.xml'), body };
}

const KIND_NAMES: Record<string, string> = {
  text: 'text document',
  spreadsheet: 'spreadsheet',
  presentation: 'presentation',
  drawing: 'drawing',
};

/** Every `style:style` in the file, automatic and named, from both parts. */
function styleElements(opened: Opened): Element[] {
  const out: Element[] = [];
  for (const doc of [opened.content, opened.styles]) {
    if (doc) out.push(...tags(doc, 'style'));
  }
  return out;
}

/** ODF writes lengths with their unit; the view needs pixels. */
const PER_UNIT: Record<string, number> = {
  cm: 96 / 2.54,
  mm: 96 / 25.4,
  in: 96,
  pt: 96 / 72,
  pc: 16,
  px: 1,
};

function lengthPx(value: string | null): number | null {
  if (!value) return null;
  const match = /^(-?[\d.]+)(cm|mm|in|pt|pc|px)$/.exec(value.trim());
  if (!match) return null;
  const per = PER_UNIT[match[2]!];
  const size = Number(match[1]);
  if (!per || !Number.isFinite(size)) return null;
  return Math.round(size * per);
}

/* ── text ────────────────────────────────────────────────────────────── */

/**
 * The text of one paragraph, spaces included.
 *
 * `textContent` is not enough: ODF collapses runs of spaces into a `<text:s>`
 * with a count, and a tab and a line break are elements too. Reading the
 * property alone turns "Ime      Prezime" into "ImePrezime", which is exactly
 * the kind of quiet damage a column of a table makes visible.
 */
function flatText(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.nodeValue ?? '';
  if (!(node instanceof Element)) return '';

  switch (node.localName) {
    case 's':
      return spacesOf(attrNum(node, 'c'));
    case 'tab':
      return '\t';
    case 'line-break':
      return '\n';
    case 'note':
    case 'annotation':
      return '';
    default:
      return [...node.childNodes].map(flatText).join('');
  }
}

/* ── spreadsheet ─────────────────────────────────────────────────────── */

/**
 * A number format, translated from a description into a code.
 *
 * ODF *describes* a format — "a day, a full stop, a month, a full stop, a
 * four-digit year" — while Excel *names* it with a code string, `dd.mm.yyyy`.
 * Nothing needs this to read the file: the display text is already in the cell.
 * It is needed by the save, which writes an `.xlsx`, and a date that arrives
 * there as the number 45823 is not a date any more.
 *
 * What it cannot express — scientific notation, fractions, conditional colours —
 * comes back empty rather than approximately, and an empty format means the
 * value is written plain. A number that lost its thousands separator is a small
 * loss; a number silently rounded by a format that was guessed at is not.
 */
function formatCode(style: Element): string {
  let code = '';

  for (const el of [...style.children]) {
    switch (el.localName) {
      case 'number': {
        const grouping = attr(el, 'grouping') === 'true';
        const minInt = Math.max(1, Math.min(attrNum(el, 'min-integer-digits') ?? 1, 12));
        const decimals = Math.min(attrNum(el, 'decimal-places') ?? 0, 10);
        const minDecimals = Math.min(attrNum(el, 'min-decimal-places') ?? decimals, decimals);

        let part = '0'.repeat(minInt);
        if (grouping) part = `#,##${part}`;
        if (decimals > 0) {
          part += `.${'0'.repeat(minDecimals)}${'#'.repeat(decimals - minDecimals)}`;
        }
        code += part;
        break;
      }
      case 'currency-symbol':
        code += `"${(el.textContent ?? '').replace(/"/g, '')}"`;
        break;
      case 'text': {
        const literal = el.textContent ?? '';
        if (!literal) break;
        // `%` is Excel's own percent operator, and the punctuation a date is
        // built from needs no quoting; everything else would be read as code.
        code += literal === '%' || /^[.,:\-/ ]+$/.test(literal) ? literal : `"${literal.replace(/"/g, '')}"`;
        break;
      }
      case 'day':
        code += attr(el, 'style') === 'long' ? 'dd' : 'd';
        break;
      case 'month':
        code +=
          attr(el, 'textual') === 'true'
            ? attr(el, 'style') === 'long'
              ? 'mmmm'
              : 'mmm'
            : attr(el, 'style') === 'long'
              ? 'mm'
              : 'm';
        break;
      case 'year':
        code += attr(el, 'style') === 'long' ? 'yyyy' : 'yy';
        break;
      case 'day-of-week':
        code += attr(el, 'style') === 'long' ? 'dddd' : 'ddd';
        break;
      case 'hours':
        code += attr(el, 'style') === 'long' ? 'hh' : 'h';
        break;
      case 'minutes':
        code += attr(el, 'style') === 'long' ? 'mm' : 'm';
        break;
      case 'seconds':
        code += attr(el, 'style') === 'long' ? 'ss' : 's';
        break;
      case 'am-pm':
        code += 'AM/PM';
        break;
      case 'text-content':
        code += '@';
        break;
      case 'scientific-number':
      case 'fraction':
      case 'boolean':
        // Expressible in a code, but not in one worth guessing at.
        return '';
      default:
        break;
    }
  }

  return code;
}

/** Cell style name → the number format code it carries. */
function cellFormats(opened: Opened): Map<string, string> {
  const byDataStyle = new Map<string, string>();
  for (const doc of [opened.content, opened.styles]) {
    if (!doc) continue;
    for (const el of doc.querySelectorAll('*')) {
      if (!/-style$/.test(el.localName) || el.localName === 'default-style') continue;
      const name = attr(el, 'name');
      if (!name || byDataStyle.has(name)) continue;
      const code = formatCode(el);
      if (code) byDataStyle.set(name, code);
    }
  }

  const byCellStyle = new Map<string, string>();
  for (const style of styleElements(opened)) {
    if (attr(style, 'family') !== 'table-cell') continue;
    const name = attr(style, 'name');
    const data = attr(style, 'data-style-name');
    const code = data ? byDataStyle.get(data) : undefined;
    if (name && code) byCellStyle.set(name, code);
  }
  return byCellStyle;
}

/** Column style name → its width in pixels. */
function columnWidths(opened: Opened): Map<string, number> {
  const widths = new Map<string, number>();
  for (const style of styleElements(opened)) {
    if (attr(style, 'family') !== 'table-column') continue;
    const name = attr(style, 'name');
    const width = lengthPx(attr(child(style, 'table-column-properties'), 'column-width'));
    if (name && width) widths.set(name, width);
  }
  return widths;
}

/**
 * Excel counts days from 1899-12-30 — the 1900 leap-year bug included.
 *
 * Exported for the checks. A date that arrives one day out is the quietest
 * possible corruption: nothing looks broken, an invoice is simply dated
 * yesterday, and the page test can only see that the cell says "date".
 */
export function serialFromDate(iso: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?))?/.exec(iso);
  if (!match) return null;
  const [, year, month, day, hours = '0', minutes = '0', seconds = '0'] = match;
  const days = Date.UTC(Number(year), Number(month) - 1, Number(day)) / 86_400_000 + 25_569;
  if (!Number.isFinite(days)) return null;

  const serial = days + (Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds)) / 86_400;

  /*
   * Excel counts a 29 February 1900 that never happened — the bug it inherited
   * from Lotus 1-2-3 and has kept ever since for the sake of files written in
   * 1985. The offset above is the one everybody uses, and it is right from
   * 1 March 1900 onward; below that line every date sits one day too late.
   *
   * Anything before Excel's own first day it cannot store as a date at all, and
   * saying so returns nothing rather than a number that would land in the wrong
   * century. The cell then keeps the text the file drew for it.
   */
  if (serial >= 61) return serial;
  return serial - 1 >= 1 ? serial - 1 : null;
}

/** A time of day is a fraction of a day, which is how both formats store it. */
function fractionFromDuration(value: string): number | null {
  const match = /^-?P(?:(\d+)D)?T(?:([\d.]+)H)?(?:([\d.]+)M)?(?:([\d.]+)S)?$/.exec(value);
  if (!match) return null;
  const [, days = '0', hours = '0', minutes = '0', seconds = '0'] = match;
  const total =
    Number(days) + (Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds)) / 86_400;
  return Number.isFinite(total) ? total : null;
}

/**
 * A formula as a person would read it.
 *
 * ODF writes `of:=SUM([.B2:.B4])`: a namespace saying which formula language it
 * is, then references in brackets with a dot for "this sheet". None of that
 * belongs in a message explaining why a cell will not open, so the shell sees
 * `SUM(B2:B4)` — the same thing the file's own author typed.
 *
 * Exported for the checks: it is a chain of substitutions over other people's
 * strings, which is where this kind of function goes wrong.
 */
export function plainFormula(raw: string): string {
  return raw
    .replace(/^[a-z0-9]+:/i, '')
    .replace(/^=/, '')
    .replace(/\[([^\]]*)\]/g, (_, inner: string) =>
      /* A range is two references either side of a colon, and each carries its
         own sheet part — `[$Prodaja.B2:.B3]`. Split first: a pattern run over
         the whole bracket swallows the colon along with the first reference. */
      inner
        .split(':')
        .map((part) => {
          const dot = part.indexOf('.');
          if (dot === -1) return part.replace(/\$/g, '');
          const sheet = part.slice(0, dot).replace(/\$/g, '');
          const ref = part.slice(dot + 1).replace(/\$/g, '');
          return sheet ? `${sheet}!${ref}` : ref;
        })
        .join(':'),
    )
    .replace(/;/g, ',');
}

function readCell(node: Element, formats: Map<string, string>): Cell | null {
  const type = attr(node, 'value-type');
  const raw = attr(node, 'value');
  const formula = attr(node, 'formula');
  const fmt = formats.get(attr(node, 'style-name') ?? '');

  const display = children(node, 'p').map(flatText).join('\n').trim();
  const common = {
    ...(formula ? { formula: plainFormula(formula), fromFormula: true } : {}),
    ...(fmt ? { fmt } : {}),
  };

  switch (type) {
    case 'float':
    case 'percentage':
    case 'currency': {
      const value = Number(raw);
      if (!Number.isFinite(value)) break;
      return { text: display || String(value), kind: 'number', raw: value, ...common };
    }
    case 'date': {
      const serial = serialFromDate(attr(node, 'date-value') ?? '');
      if (serial === null) break;
      return {
        text: display || (attr(node, 'date-value') ?? ''),
        kind: 'date',
        raw: serial,
        ...common,
        fmt: fmt ?? 'dd.mm.yyyy',
      };
    }
    case 'time': {
      const fraction = fractionFromDuration(attr(node, 'time-value') ?? '');
      if (fraction === null) break;
      return {
        text: display || (attr(node, 'time-value') ?? ''),
        kind: 'date',
        raw: fraction,
        ...common,
        fmt: fmt ?? 'hh:mm',
      };
    }
    case 'boolean': {
      const value = (attr(node, 'boolean-value') ?? '').toLowerCase() === 'true';
      return { text: display || (value ? t('TRUE') : t('FALSE')), kind: 'bool', raw: value, ...common };
    }
    default:
      break;
  }

  const text = display || attr(node, 'string-value') || '';
  return text ? { text, kind: 'text', raw: text, ...common } : null;
}

/** What of a cell is not its text: a note to it, a picture in it. */
const NOT_THE_TEXT = new Set(['note', 'annotation', 'frame']);

/**
 * The first `text:a` in the paragraphs of a cell, as `ods-edit.ts` finds it to keep it
 * on a retype: in one of the cell's own paragraphs, and not in a note to it. Gone
 * through without recursion, because how deep a file nests is up to the file.
 */
export function cellAnchor(cell: Element): Element | null {
  for (const paragraph of children(cell, 'p')) {
    if (paragraph.namespaceURI !== TEXT_NS) continue;
    const left: Element[] = [...paragraph.children].reverse();
    for (let el = left.pop(); el; el = left.pop()) {
      if (el.localName === 'a' && el.namespaceURI === TEXT_NS) return el;
      if (NOT_THE_TEXT.has(el.localName)) continue;
      for (let i = el.children.length - 1; i >= 0; i--) left.push(el.children[i]!);
    }
  }
  return null;
}

/** Where a cell leads: its first link, or a `HYPERLINK` with the address written in it. */
function linkOfCell(node: Element): CellLink | null {
  const anchor = cellAnchor(node);
  // The `xlink:href`, which LibreOffice follows, and not any other attribute of that name.
  const link = anchor ? odfLink(anchor.getAttributeNS('http://www.w3.org/1999/xlink', 'href') ?? '') : null;
  if (link) return link;
  const formula = attr(node, 'formula');
  // The address before `plainFormula` has made a comma of every semicolon, in it as well.
  return formula && formula.length <= MAX_FORMULA_CHARS ? linkInFormula(formula.replace(/^(?:of:)?=/, '')) : null;
}

/** Rows sit inside grouping and header wrappers as often as directly in the table. */
function rowsOf(node: Element): Element[] {
  const out: Element[] = [];
  for (const el of [...node.children]) {
    if (el.localName === 'table-row') out.push(el);
    else if (/^table-(rows|header-rows|row-group)$/.test(el.localName)) out.push(...rowsOf(el));
  }
  return out;
}

function columnsOf(node: Element): Element[] {
  const out: Element[] = [];
  for (const el of [...node.children]) {
    if (el.localName === 'table-column') out.push(el);
    else if (/^table-(columns|header-columns|column-group)$/.test(el.localName)) {
      out.push(...columnsOf(el));
    }
  }
  return out;
}

function readTable(
  node: Element,
  formats: Map<string, string>,
  widthByStyle: Map<string, number>,
  index: number,
  budget: { links: number },
): { sheet: Sheet; truncated: boolean } {
  const cells = new Map<string, Cell>();
  const links = new Map<string, CellLink>();
  const merges: Merge[] = [];
  const widths = new Map<number, number>();
  let maxRow = 0;
  let maxCol = 0;
  let truncated = false;

  let column = 0;
  for (const col of columnsOf(node)) {
    const repeat = Math.max(1, attrNum(col, 'number-columns-repeated') ?? 1);
    const width = widthByStyle.get(attr(col, 'style-name') ?? '');
    for (let i = 0; i < repeat && column < MAX_COLS; i++, column++) {
      if (width) widths.set(column, width);
    }
  }

  const linkOf = new Map<Element, CellLink | null>();
  let row = 0;
  for (const rowNode of rowsOf(node)) {
    if (row >= MAX_ROWS) {
      truncated = true;
      break;
    }

    const rowRepeat = Math.max(1, attrNum(rowNode, 'number-rows-repeated') ?? 1);
    const cellNodes = [...rowNode.children].filter((el) =>
      /^(covered-)?table-cell$/.test(el.localName),
    );

    /* A repeated row is only worth writing out when it holds something. The
       thousand empty ones at the bottom of every LibreOffice sheet are a jump,
       not a thousand rows. */
    const hasContent = cellNodes.some((el) => el.children.length > 0 || attr(el, 'value') !== null);
    const rows = hasContent ? Math.min(rowRepeat, MAX_REPEAT) : 1;

    for (let r = 0; r < rows && row + r < MAX_ROWS; r++) {
      const y = row + r;
      let x = 0;

      for (const cellNode of cellNodes) {
        if (x >= MAX_COLS) {
          truncated = true;
          break;
        }

        const repeat = Math.max(1, attrNum(cellNode, 'number-columns-repeated') ?? 1);
        const covered = cellNode.localName === 'covered-table-cell';
        const cell = covered ? null : readCell(cellNode, formats);

        if (!cell) {
          x += repeat;
          continue;
        }

        const spanCols = Math.max(1, attrNum(cellNode, 'number-columns-spanned') ?? 1);
        const spanRows = Math.max(1, attrNum(cellNode, 'number-rows-spanned') ?? 1);
        // Once for the cell, however many times it is repeated, and only while any are left.
        let link = linkOf.get(cellNode);
        if (link === undefined) linkOf.set(cellNode, (link = budget.links > 0 ? linkOfCell(cellNode) : null));

        for (let i = 0; i < Math.min(repeat, MAX_REPEAT) && x < MAX_COLS; i++, x++) {
          cells.set(`${y},${x}`, cell);
          if (link && budget.links-- > 0) links.set(`${y},${x}`, link);
          if (y > maxRow) maxRow = y;
          if (x > maxCol) maxCol = x;
          if (spanCols > 1 || spanRows > 1) {
            merges.push({ row: y, col: x, rows: spanRows, cols: spanCols });
          }
        }
      }
    }

    row += hasContent ? Math.min(rowRepeat, MAX_REPEAT) : rowRepeat;
  }

  return {
    sheet: {
      name: attr(node, 'name') ?? `${t('Sheet')} ${index + 1}`,
      /* Every sheet lives in the same part — a `.ods` keeps the whole
         spreadsheet in one `content.xml`, and which table is which is decided
         by order. See `ods-edit.ts`. */
      path: 'content.xml',
      rows: maxRow + 1,
      cols: maxCol + 1,
      cells,
      merges,
      widths,
      ...(links.size > 0 ? { links } : {}),
    },
    truncated,
  };
}

/**
 * `.ods` → the same grid `.xlsx` and `.xls` get.
 *
 * Editable, and saved back into the `.ods` itself — `ods-edit.ts` rewrites only
 * the cells that were retyped. Its formulas are worked out again on an edit the
 * way an `.xlsx`'s are, once `plainFormula` has taken them out of OpenFormula.
 */
export function readOds(bytes: Uint8Array): Workbook {
  const opened = open(bytes, 'spreadsheet');
  const formats = cellFormats(opened);
  const widthByStyle = columnWidths(opened);

  const sheets: Sheet[] = [];
  const notes = new Set<string>();
  const budget = { links: MOST_LINKS };

  for (const node of children(opened.body, 'table')) {
    const { sheet, truncated } = readTable(node, formats, widthByStyle, sheets.length, budget);
    if (truncated) {
      notes.add(truncationNote());
    }
    sheets.push(sheet);
  }
  if (budget.links < 0) notes.add('Only the first 200,000 links of a workbook are shown.');

  if (sheets.length === 0) throw new Error(t('The workbook has no readable sheet.'));

  if (tag(opened.content, 'object') || tag(opened.content, 'object-ole')) {
    notes.add('Charts are not shown.');
  }
  if (Object.keys(opened.archive).some((name) => name.startsWith('Pictures/'))) {
    notes.add('Images inside sheets are not shown.');
  }
  if (tag(opened.content, 'database-ranges') || tag(opened.content, 'named-expressions')) {
    notes.add('Filters and frozen panes are not applied.');
  }
  /* The same sentence as `.xlsx`, because it is the same behaviour: `#settle`
     recalculates every kind of workbook. It used to say formulas are never
     recalculated, which was true of the reader and not of the editor. */
  notes.add(
    'Formulas are worked out again only where a cell they read has been retyped, and only SUM, SUMIFS, COUNTIFS and plain arithmetic; every other formula is marked as out of date rather than recalculated. Untouched formulas show the value stored in the file.',
  );

  return { sheets, notes: [...notes], archive: opened.archive, kind: 'odf' };
}

/* ── text document ───────────────────────────────────────────────────── */

interface TextStyle {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  color?: string;
  background?: string;
}

interface Context {
  archive: Archive;
  text: Map<string, TextStyle>;
  /** Style name → whether its list is numbered rather than bulleted. */
  ordered: Map<string, boolean>;
  urls: string[];
  notes: Set<string>;
  /** Node → the piece of `content.xml` it may be rewritten through; empty for a spreadsheet. */
  pieces: Map<Node, number>;
  /** Each `text:p` and `text:h` → its ordinal, the one `findOdtParagraphs` counts it by. */
  paraIndex: Map<Element, number>;
  /** The paragraphs the view names — the body's, or none when the two counts disagree. */
  insertable: Set<number>;
  /** Each `table:table-row` → its ordinal, the one `findOdtRows` counts it by. */
  rowIndex: Map<Element, number>;
  /** The rows the view names — all of them, or none when the two counts disagree. */
  markedRows: Set<number>;
  /** How many cells of its own each row has, as the core counts them — a cell another covers not one. */
  rowCells: Map<number, number>;
}

const TABLE_NS = 'urn:oasis:names:tc:opendocument:xmlns:table:1.0';

const TEXT_NS = 'urn:oasis:names:tc:opendocument:xmlns:text:1.0';

/**
 * Why the scan and the parser did not read this part alike; `null` when they
 * did. Asked of what the parser actually saw rather than of rules about what
 * it would see: the root's declarations as the parser bound them, and every
 * element by its name, in order. Rules alone missed a declaration hidden in a
 * value the scan's pattern did not end (the second review of card 459).
 */
function sameAsParsed(xml: string, content: Document): string | null {
  const XMLNS = 'http://www.w3.org/2000/xmlns/';
  const root = content.documentElement;
  const parsed = new Map<string, string>();
  for (const attribute of root.attributes) {
    if (attribute.namespaceURI === XMLNS) parsed.set(attribute.prefix ? attribute.localName : '', attribute.value);
  }
  const scanned = rootNamespaces(xml);
  if (parsed.size !== scanned.size || [...parsed].some(([prefix, uri]) => scanned.get(prefix) !== uri)) {
    return 'the namespaces are read differently';
  }
  const names = scannedElements(xml);
  /* The document's `*` is every element, the root among them. */
  const elements = [...content.querySelectorAll('*')];
  if (names.length !== elements.length || elements.some((element, i) => element.tagName !== names[i])) {
    return 'the elements are read differently';
  }
  return null;
}

/** Marks the element that shows a paragraph with its ordinal, where the plan may name it. */
function markParagraph<T extends HTMLElement>(element: T, node: Element, ctx: Context): T {
  const index = ctx.paraIndex.get(node);
  if (index !== undefined && ctx.insertable.has(index)) element.dataset.paragraph = String(index);
  return element;
}

function textStyles(opened: Opened): Map<string, TextStyle> {
  const styles = new Map<string, TextStyle>();

  for (const style of styleElements(opened)) {
    const name = attr(style, 'name');
    const props = child(style, 'text-properties');
    if (!name || !props) continue;

    const entry: TextStyle = {};
    if ((attr(props, 'font-weight') ?? '') === 'bold') entry.bold = true;
    if (/^(italic|oblique)$/.test(attr(props, 'font-style') ?? '')) entry.italic = true;

    const underline = attr(props, 'text-underline-style');
    if (underline && underline !== 'none') entry.underline = true;

    const strike = attr(props, 'text-line-through-style');
    if (strike && strike !== 'none') entry.strike = true;

    const color = attr(props, 'color');
    if (color && color !== 'transparent') entry.color = color;

    const background = attr(props, 'background-color');
    if (background && background !== 'transparent') entry.background = background;

    if (Object.keys(entry).length > 0) styles.set(name, entry);
  }

  return styles;
}

/**
 * List style name → numbered or bulleted.
 *
 * A list carries the name of a style, and that style says per level whether the
 * marker is a number, a bullet or an image. The first level decides here, as it
 * does for Word: a list that changes kind halfway down its levels is rare enough
 * that following it would cost more than it is worth.
 */
function listStyles(opened: Opened): Map<string, boolean> {
  const ordered = new Map<string, boolean>();
  for (const doc of [opened.content, opened.styles]) {
    if (!doc) continue;
    for (const style of tags(doc, 'list-style')) {
      const name = attr(style, 'name');
      if (!name) continue;
      const first = [...style.children][0];
      ordered.set(name, first?.localName === 'list-level-style-number');
    }
  }
  return ordered;
}

function buildImage(frame: Element, ctx: Context): HTMLElement | null {
  const image = child(frame, 'image');
  const href = attr(image, 'href');

  if (!href) {
    if (child(frame, 'object') || child(frame, 'object-ole')) {
      ctx.notes.add('Embedded objects (equations, OLE) are not shown.');
    }
    return null;
  }
  if (/^[a-z]+:\/\//i.test(href)) {
    ctx.notes.add('Images linked from outside the document are not loaded.');
    return null;
  }

  const url = imageUrl(ctx.archive, href.replace(/^\.?\//, ''));
  if (!url) {
    ctx.notes.add('Some images use a format the browser cannot render (EMF/WMF).');
    return null;
  }
  ctx.urls.push(url);

  const img = document.createElement('img');
  img.src = url;
  img.alt = child(frame, 'desc')?.textContent ?? '';
  const width = lengthPx(attr(frame, 'width'));
  if (width) img.style.width = `${width}px`;
  return img;
}

/** The formatting a `text:span` carries, applied by wrapping its content. */
function wrapStyled(nodes: Node[], style: TextStyle | undefined): Node[] {
  if (!style || nodes.length === 0) return nodes;

  let wrapper: HTMLElement | null = null;
  const wrap = (tagName: string) => {
    const el = document.createElement(tagName);
    if (wrapper) el.appendChild(wrapper);
    else for (const node of nodes) el.appendChild(node);
    wrapper = el;
  };

  if (style.bold) wrap('strong');
  if (style.italic) wrap('em');
  if (style.underline) wrap('u');
  if (style.strike) wrap('s');

  if (style.color || style.background) {
    wrap('span');
    const span = wrapper as unknown as HTMLElement;
    if (style.color) span.style.color = style.color;
    if (style.background) span.style.background = style.background;
  }

  return wrapper ? [wrapper] : nodes;
}

/* ── pairing the tree with the bytes ─────────────────────────────────── */

/**
 * Consecutive text and spacing nodes, grouped exactly as `findOdtPieces` groups
 * the character data they were parsed from.
 */
function spacingRuns(element: Element): Node[][] {
  const runs: Node[][] = [];
  let run: Node[] | null = null;

  for (const node of element.childNodes) {
    const belongs =
      node.nodeType === Node.TEXT_NODE
        ? (node.nodeValue ?? '') !== ''
        : node instanceof Element && (node.localName === 's' || node.localName === 'tab');

    if (!belongs) {
      run = null;
      continue;
    }
    if (!run) {
      run = [];
      runs.push(run);
    }
    run.push(node);
  }

  return runs;
}

function textOfRun(run: Node[]): string {
  return run
    .map((node) =>
      node.nodeType === Node.TEXT_NODE
        ? (node.nodeValue ?? '')
        : (node as Element).localName === 's'
          ? spacesOf(attrNum(node as Element, 'c'))
          : '\t',
    )
    .join('');
}

/**
 * Which piece of `content.xml` each node in the tree belongs to.
 *
 * The pairing is by **container**: a piece knows which element holds it, counted
 * over every element in document order, and `querySelectorAll('*')` counts the
 * same elements in the same order. Inside that element the pieces and the nodes
 * are matched in order, and then — the part that makes this safe — the text of
 * each pair has to agree, character for character, before anything is offered.
 *
 * A disagreement therefore costs one element's worth of editing rather than the
 * document's. Whatever the reason for it — a comment inside a paragraph, a
 * `CDATA` section, line endings a parser normalised — the piece stays readable
 * and is simply not offered for rewriting.
 */
function pairPieces(content: Document, pieces: OdtPiece[]): Map<Node, number> {
  const map = new Map<Node, number>();
  const elements = [...content.querySelectorAll('*')];

  const byContainer = new Map<number, OdtPiece[]>();
  for (const piece of pieces) {
    const list = byContainer.get(piece.container);
    if (list) list.push(piece);
    else byContainer.set(piece.container, [piece]);
  }

  for (const [ordinal, list] of byContainer) {
    const element = elements[ordinal];
    if (!element) continue;

    const runs = spacingRuns(element);
    if (runs.length !== list.length) continue;

    for (let i = 0; i < runs.length; i++) {
      const piece = list[i]!;
      const run = runs[i]!;
      /* Nothing visible to click on, so nothing to offer: a piece that is only
         spacing would be an invisible target between two words. */
      if (piece.refusal || piece.text.trim() === '') continue;
      if (textOfRun(run) !== piece.text) continue;
      for (const node of run) map.set(node, piece.index);
    }
  }

  return map;
}

/**
 * The content of one `text:p` or `text:h`.
 *
 * The nodes of a piece that can be rewritten are gathered into a marked wrapper
 * as they are produced, so a double-click reaches the whole of it — text and the
 * spacing inside it alike. The marker is the one the Word editor uses, because
 * the editor above them does not need to know which format it is looking at.
 */
function inlineContent(parent: Node, ctx: Context): Node[] {
  const out: Node[] = [];
  let piece: { index: number; wrapper: HTMLElement } | null = null;

  /** Content that belongs to a piece goes into that piece's wrapper; the rest ends it. */
  const emit = (source: Node, nodes: Node[]): void => {
    const index = ctx.pieces.get(source);
    if (index === undefined) {
      piece = null;
      out.push(...nodes);
      return;
    }
    let current = piece;
    if (!current || current.index !== index) {
      const wrapper = document.createElement('span');
      wrapper.className = 'ul-office-run';
      wrapper.dataset.run = String(index);
      out.push(wrapper);
      current = { index, wrapper };
      piece = current;
    }
    current.wrapper.append(...nodes);
  };

  const plain = (nodes: Node[]): void => {
    piece = null;
    out.push(...nodes);
  };

  for (const node of [...parent.childNodes]) {
    if (node.nodeType === Node.TEXT_NODE) {
      const value = node.nodeValue ?? '';
      if (value) emit(node, [document.createTextNode(value)]);
      continue;
    }
    if (!(node instanceof Element)) continue;

    switch (node.localName) {
      case 'span':
        plain(wrapStyled(inlineContent(node, ctx), ctx.text.get(attr(node, 'style-name') ?? '')));
        break;
      case 'a': {
        const link = document.createElement('a');
        const href = attr(node, 'href');
        if (href) {
          link.href = href;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
        }
        link.append(...inlineContent(node, ctx));
        plain(link.textContent ? [link] : []);
        break;
      }
      case 's':
        emit(node, [document.createTextNode(spacesOf(attrNum(node, 'c')))]);
        break;
      case 'tab':
        /* A real tab character, not the space it used to be drawn as: the
           browser draws the two identically, and the one that comes back out of
           the box when this text is retyped is the one that was in the file. */
        emit(node, [document.createTextNode('\t')]);
        break;
      case 'line-break':
        plain([document.createElement('br')]);
        break;
      case 'frame': {
        const image = buildImage(node, ctx);
        plain(image ? [image] : []);
        break;
      }
      case 'note':
        ctx.notes.add('Footnotes and endnotes are not shown.');
        plain([]);
        break;
      case 'annotation':
      case 'annotation-end':
        ctx.notes.add('Comments are not shown.');
        plain([]);
        break;
      case 'change-start':
      case 'change':
      case 'change-end':
        ctx.notes.add('Tracked changes are shown as accepted; deleted text is not visible.');
        plain([]);
        break;
      case 'bookmark':
      case 'bookmark-start':
      case 'bookmark-end':
      case 'soft-page-break':
      case 'sequence-decls':
        plain([]);
        break;
      default:
        // Fields — a date, a page number, a cross-reference — carry the text
        // the writing program last drew, and that is the honest thing to show.
        // It is shown and not offered for retyping: it is a result, and the
        // program that made it writes it again the moment the file is opened.
        plain(inlineContent(node, ctx));
        break;
    }
  }

  return out;
}

/**
 * A `table:table` inside a text document.
 *
 * Merges are simpler here than in Word: the spanning cell states how far it
 * reaches, and the cells it covers are written out as `covered-table-cell`
 * placeholders. So the span is copied straight across and the placeholders only
 * move the column cursor — nothing has to be counted up as the rows go by.
 */
function buildTable(node: Element, ctx: Context): HTMLElement {
  const table = document.createElement('table');
  const headerRows = new Set(rowsOf(tag(node, 'table-header-rows') ?? node));
  const isHeaderWrapper = child(node, 'table-header-rows') !== null;

  for (const rowNode of rowsOf(node)) {
    const row = document.createElement('tr');
    /* The ordinal a new row names, on the row itself — a row that may not
       take one too, so the seam can be asked why. */
    const index = ctx.rowIndex.get(rowNode);
    if (index !== undefined && ctx.markedRows.has(index)) row.dataset.row = String(index);
    const header = isHeaderWrapper && headerRows.has(rowNode);

    /* The row's own cells counted as the core counts them for a merge — a
       place another cell covers is not one (`OdtMerge`). */
    /* Only cells of the table namespace, as the core reads them: a
       `foo:table-cell` before the row's own was counted here and not there,
       and a merge took the cells next to the ones selected (the review of
       3216ac5). And a row is named for a merge only where both count its
       cells alike. */
    let at = -1;
    const own = [...rowNode.children].filter((cell) => cell.namespaceURI === TABLE_NS && cell.localName === 'table-cell');
    const counted = index !== undefined && ctx.rowCells.get(index) === own.length;
    for (const cellNode of [...rowNode.children]) {
      if (cellNode.namespaceURI !== TABLE_NS) continue;
      if (!/^(covered-)?table-cell$/.test(cellNode.localName)) continue;
      if (cellNode.localName === 'covered-table-cell') continue;
      at++;

      const repeat = Math.min(Math.max(1, attrNum(cellNode, 'number-columns-repeated') ?? 1), 64);
      const spanCols = Math.max(1, attrNum(cellNode, 'number-columns-spanned') ?? 1);
      const spanRows = Math.max(1, attrNum(cellNode, 'number-rows-spanned') ?? 1);

      for (let i = 0; i < repeat; i++) {
        const cell = document.createElement(header ? 'th' : 'td');
        if (spanCols > 1) cell.colSpan = spanCols;
        if (spanRows > 1) cell.rowSpan = spanRows;
        /* Named for a merge only in a row the core named, and only a cell
           written once for itself: a merge names what the file holds. The
           span goes with it, for the editor to draw a merge and undo it. */
        if (row.dataset.row !== undefined && counted && repeat === 1) {
          cell.dataset.tc = String(at);
          cell.dataset.span = String(spanCols);
        }

        for (const inner of [...cellNode.children]) {
          if (inner.localName === 'p' || inner.localName === 'h') {
            const p = document.createElement('p');
            p.append(...inlineContent(inner, ctx));
            cell.appendChild(p);
          } else if (inner.localName === 'table') {
            cell.appendChild(buildTable(inner, ctx));
          } else if (inner.localName === 'list') {
            cell.appendChild(buildList(inner, ctx));
          }
        }

        row.appendChild(cell);
      }
    }

    table.appendChild(row);
  }

  return table;
}

function buildList(node: Element, ctx: Context, level = 0): HTMLElement {
  const name = attr(node, 'style-name') ?? '';
  const list = document.createElement(ctx.ordered.get(name) ? 'ol' : 'ul');
  if (level > 0) list.dataset.level = String(Math.min(level, 4));

  for (const itemNode of [...node.children]) {
    if (!/^list-(item|header)$/.test(itemNode.localName)) continue;

    const item = document.createElement('li');
    /* An item of one paragraph is that paragraph's line, and is named for it
       as a Word list item is (`markParagraph` names only what the core lets
       be reshaped: an item of a list in the body, holding nothing else). */
    const lines = [...itemNode.children].filter((inner) => inner.localName === 'p' || inner.localName === 'h');
    if (lines.length === 1 && itemNode.children.length === 1) markParagraph(item, lines[0]!, ctx);
    for (const inner of [...itemNode.children]) {
      if (inner.localName === 'p' || inner.localName === 'h') {
        item.append(...inlineContent(inner, ctx));
      } else if (inner.localName === 'list') {
        item.appendChild(buildList(inner, ctx, level + 1));
      }
    }
    list.appendChild(item);
  }

  return list;
}

/**
 * `.odt` → the same reading view a `.docx` gets: headings, paragraphs,
 * formatting, lists, tables and images in their places — and the same editing,
 * a piece of text at a time, written back into the file it was read from.
 *
 * The `Preview` carries a `source` only where at least one piece of the tree
 * could be paired with the bytes it was parsed from. Where none could, the view
 * is handed over without one, which is how this codebase says read-only: a
 * document offered for editing that cannot be saved is a promise broken at the
 * worst possible moment.
 */
export function readOdt(bytes: Uint8Array): Preview {
  const opened = open(bytes, 'text');

  /*
   * The pieces are read from the raw part, and the tree from the same bytes
   * parsed. Neither is derived from the other — they are paired, and only where
   * they agree letter for letter is an edit offered.
   */
  const xml = readText(opened.archive, 'content.xml') ?? '';
  const pieces = findOdtPieces(xml);
  const paragraphs = findOdtParagraphs(xml);
  /* A part the scanner and the parser could read differently is shown and not
     edited (`odtIsPlain`); and `styles.xml` is read for the style a new
     paragraph hands on only when it parsed and is as plain — otherwise its
     names would be copied out of a part nobody checked (the review of 459). */
  const plain = odtIsPlain(xml) ?? sameAsParsed(xml, opened.content);
  const stylesXml = opened.styles ? readText(opened.archive, 'styles.xml') : null;
  const styles = readOdtStyles(
    xml,
    stylesXml !== null && opened.styles && odtIsPlain(stylesXml) === null && sameAsParsed(stylesXml, opened.styles) === null
      ? stylesXml
      : null,
  );
  /* What styles.xml points into the body — a footer's "page X of Y" — read
     whether or not that part is plain: it can only refuse more (the review of
     202e7fe). */
  if (stylesXml !== null) styles.pointed = odtPointedNames(stylesXml);

  /* The paragraphs are counted over the raw part and over the parsed tree, and
     a paragraph is named in the view only when the two counts agree — a new
     paragraph written after the wrong one is worse than none. */
  const rows = findOdtRows(xml);
  const paraIndex = new Map<Element, number>();
  const rowIndex = new Map<Element, number>();
  for (const el of opened.content.querySelectorAll('*')) {
    if (el.namespaceURI === TEXT_NS && (el.localName === 'p' || el.localName === 'h')) {
      paraIndex.set(el, paraIndex.size);
    } else if (el.namespaceURI === TABLE_NS && el.localName === 'table-row') {
      rowIndex.set(el, rowIndex.size);
    }
  }

  const ctx: Context = {
    archive: opened.archive,
    text: textStyles(opened),
    ordered: listStyles(opened),
    urls: [],
    notes: new Set(),
    /* Not plain: nothing is named, so nothing can be pointed at. */
    pieces: plain === null ? pairPieces(opened.content, pieces) : new Map(),
    paraIndex,
    insertable:
      plain === null && paraIndex.size === paragraphs.length
        ? new Set(paragraphs.filter((one) => one.refusal === null).map((one) => one.index))
        : new Set(),
    rowIndex,
    markedRows: plain === null && rowIndex.size === rows.length ? new Set(rows.map((one) => one.index)) : new Set(),
    rowCells: new Map(rows.map((one) => [one.index, one.cells.filter((cell) => !cell.covered).length])),
  };

  const body = document.createElement('div');
  body.className = 'ul-office-doc';
  const outline: PreviewOutline[] = [];

  const walk = (parent: Element, into: HTMLElement): void => {
    for (const node of [...parent.children]) {
      switch (node.localName) {
        case 'h': {
          const content = inlineContent(node, ctx);
          const level = Math.min(Math.max(attrNum(node, 'outline-level') ?? 1, 1), 6);
          const element = markParagraph(document.createElement(`h${level}`), node, ctx);
          element.append(...content);
          element.id = `naslov-${outline.length}`;
          outline.push({
            id: element.id,
            label: (element.textContent ?? '').trim().slice(0, 120),
            depth: Math.min(level - 1, 3),
          });
          into.appendChild(element);
          break;
        }
        case 'p': {
          const content = inlineContent(node, ctx);
          if (content.length === 0) {
            // An empty paragraph is deliberate spacing, not junk.
            const spacer = markParagraph(document.createElement('p'), node, ctx);
            spacer.className = 'ul-office-blank';
            into.appendChild(spacer);
            break;
          }
          const p = markParagraph(document.createElement('p'), node, ctx);
          if (/quotation/i.test(attr(node, 'style-name') ?? '')) p.className = 'ul-office-quote';
          p.append(...content);
          into.appendChild(p);
          break;
        }
        case 'list':
          into.appendChild(buildList(node, ctx));
          break;
        case 'table':
          into.appendChild(buildTable(node, ctx));
          break;
        case 'frame': {
          const image = buildImage(node, ctx);
          if (image) {
            const wrapper = document.createElement('p');
            wrapper.appendChild(image);
            into.appendChild(wrapper);
          }
          break;
        }
        case 'tracked-changes':
          ctx.notes.add('Tracked changes are shown as accepted; deleted text is not visible.');
          break;
        default:
          /* Sections, generated tables of contents and index bodies hold
             ordinary paragraphs one level down — walking into them shows the
             text rather than dropping it. */
          walk(node, into);
          break;
      }
    }
  };

  walk(opened.body, body);

  if (opened.styles && (tag(opened.styles, 'header') || tag(opened.styles, 'footer'))) {
    ctx.notes.add('Page headers and footers are not shown.');
  }

  const meta = readXml(opened.archive, 'meta.xml');
  const title = (meta ? tag(meta, 'title')?.textContent : '')?.trim() ?? '';

  if (plain !== null) ctx.notes.add('This document is written in a way this program does not edit safely — it is shown, not edited.');

  return {
    title,
    body,
    text: (body.textContent ?? '').replace(/\s+/g, ' ').trim(),
    outline,
    notes: [...ctx.notes],
    release: () => {
      for (const url of ctx.urls) URL.revokeObjectURL(url);
      ctx.urls.length = 0;
    },
    source:
      ctx.pieces.size > 0 && plain === null
        ? odtSource(opened.archive, xml, pieces, paragraphs, styles, ctx.insertable, rows, ctx.markedRows)
        : undefined,
  };
}

/** A reason the pure half gives in English, said to a person in their own language. */
function said(why: string, act: 'add' | 'remove' | 'split' | 'join'): string {
  switch (why) {
    case 'the paragraph is in a list':
      return t('This list item holds more than one paragraph or a list of its own, or its list is not in the body — it cannot be changed here yet.');
    case 'the last item of a list':
      return t('The last item of a list cannot be removed here — the list would be left empty.');
    case 'the list item sets the number its list restarts at':
      return t('This list item sets the number its list restarts at — removing it would renumber the items after it.');
    case 'the next list item has settings of its own':
      return t('The next list item has settings of its own — where its numbering restarts, or its own style — which joining would lose.');
    case 'the paragraphs are not in the same list':
      return t('These paragraphs are not in the same list, so they cannot be joined here.');
    case 'the paragraph starts a page':
      return act === 'join'
        ? t('The next paragraph starts a new page or page style — joining them would lose it.')
        : act === 'split'
          ? t('This paragraph starts a new page or page style — splitting it would start a second one.')
          : t('This paragraph starts a new page or page style — removing it would change the pages after it.');
    case 'the paragraph holds a picture or an object':
      return t('This paragraph holds a picture or an object — removing it here would take that too.');
    case 'the paragraph holds text the view does not show':
      return t('This paragraph holds a text box or a comment this view does not show — removing it would take that text too.');
    case 'a tracked change is recorded in the paragraph':
      return t('A tracked change is recorded in this paragraph — changing it would leave the record describing other text.');
    case 'a tracked change is recorded where the paragraphs meet':
      return t('A tracked change is recorded where these paragraphs meet — joining them would lose it.');
    case 'a marked stretch continues outside the paragraph':
      return act === 'split'
        ? t('A comment or a reference mark runs through this spot — splitting here would cut it in two.')
        : t('A comment or a reference mark continues outside this paragraph.');
    case 'the paragraph holds a place something else points to':
      return t('A cross-reference or a link points to a bookmark in this paragraph — removing it would leave that pointing nowhere.');
    case 'a bookmark continues outside the paragraph':
      return t('A bookmark starts or ends in this paragraph and continues outside it.');
    case 'the text is inside an element a cut would tear in two':
      return t('The cursor is inside a link or a field — splitting here would cut it in two.');
    case 'the text cannot be retyped':
      return t('This text is drawn by the program that wrote the file, so it cannot be split.');
    case 'the last paragraph of the document':
      return t('The last remaining paragraph of a document cannot be removed.');
    case 'nothing follows the paragraph':
      return t('Nothing follows this paragraph to join to it.');
    case 'something stands between the two paragraphs':
      return t('Something stands between these paragraphs — a table, a list, a section or a picture.');
    case 'there is no such paragraph':
      return t('This piece of text is not in a paragraph of the document.');
    default:
      return act === 'add'
        ? t('A new paragraph can only go into the body of the document — not into a table cell or a text box.')
        : act === 'remove'
          ? t('Only a paragraph in the body of the document can be removed — not one in a table cell or a text box.')
          : act === 'split'
            ? t('Only a paragraph in the body of the document can be split — not one in a table cell or a text box.')
            : t('Only paragraphs in the body of the document can be joined — not ones in a table cell or a text box.');
  }
}

/**
 * The seam the editor writes through.
 *
 * Every save applies the whole plan to the file **as it was opened**, so the
 * ranges never move underneath the ordinals and writing twice writes the same
 * bytes. `paragraphs` is offered when the view named at least one paragraph of
 * the body — the guard the Word reader keeps, for the same reason.
 */
function odtSource(
  archive: Archive,
  xml: string,
  pieces: OdtPiece[],
  paragraphs: OdtParagraph[],
  styles: OdtStyles,
  insertable: Set<number>,
  rows: OdtRow[],
  markedRows: Set<number>,
): NonNullable<Preview['source']> {
  /** The survivors of the plan so far, for the rules that judge what would be left. */
  const alive = (planned: ReadonlySet<number>) =>
    new Set(paragraphs.filter((one) => one.refusal === null && !planned.has(one.index)).map((one) => one.index));

  return {
    /* A piece's ordinal is its place in the list, and stays so: a rewrite moves
       the ranges, never the order. */
    textOf: (index) => pieces[index]?.text ?? '',
    write: (edits, added, removed, divided, joined, newRows, merged) => {
      let written: string;
      try {
        written = applyOdtEdits(xml, pieces, edits, {
          paragraphs,
        styles,
        inserts: (added ?? []).map((one) => ({ after: one.after, text: one.text })),
        removals: removed,
        cuts: (divided ?? []).map((one) => ({ piece: one.index, parts: one.parts })),
        joins: joined,
        rows,
        rowInserts: (newRows ?? []).map((one) => ({ after: one.after, cells: one.cells })),
          merges: (merged ?? []).map((one) => ({ row: one.row, from: one.from, count: one.count })),
        });
      } catch (err) {
        /* Two changes that would write over each other: nothing is written,
           as for a part the parser would refuse (the review of 3216ac5). */
        if (err instanceof OdtOverlap) {
          throw new Error(t('This change could not be written as a well-formed document, so nothing was saved.'));
        }
        throw err;
      }
      /* Read back by a real parser before it goes anywhere: the writer works
         on byte ranges, and a part it got wrong is a document nobody opens
         again — refused here, the file on disk stays as it was (the review
         of card 459). */
      const check = new DOMParser().parseFromString(written, 'application/xml');
      if (check.getElementsByTagName('parsererror').length > 0) {
        throw new Error(t('This change could not be written as a well-formed document, so nothing was saved.'));
      }
      return writeOdf(archive, written);
    },

    paragraphs:
      insertable.size > 0
        ? {
            refusalNear: (index) => {
              const piece = pieces[index];
              const paragraph = piece ? paragraphOf(paragraphs, piece) : null;
              if (!paragraph) return t('This piece of text is not in a paragraph of the document.');
              return paragraph.refusal ? said(paragraph.refusal, 'add') : null;
            },
            removalRefusalAt: (paragraph, planned) => {
              const why = odtRemovalRefusal(xml, paragraphs, styles, paragraph, alive(planned));
              return why === null ? null : said(why, 'remove');
            },
            divisionRefusalAt: (index) => {
              const piece = pieces[index];
              if (!piece) return t('This piece of text is not in a paragraph of the document.');
              const why = odtDivisionRefusal(xml, paragraphs, styles, piece);
              return why === null ? null : said(why, 'split');
            },
            joinRefusalAt: (paragraph, planned) => {
              const why = odtJoinRefusal(xml, paragraphs, styles, paragraph, alive(planned));
              return why === null ? null : said(why, 'join');
            },
            emptyAt: (paragraph, edits) => {
              const span = paragraphs[paragraph];
              return span ? odtShowsNothing(xml, pieces, span, edits) : false;
            },
            alike: (a, b) => {
              const first = paragraphs[a];
              const second = paragraphs[b];
              return !!first && !!second && odtAlike(first, second);
            },
            continuedRunAt: (paragraph) => {
              const span = paragraphs[paragraph];
              return span ? (lastPieceOf(xml, pieces, paragraphs, span)?.index ?? null) : null;
            },
          }
        : undefined,

    /* Rows, by the same guard; and cells merged across (card 525). */
    rows:
      markedRows.size > 0
        ? {
            refusalAt: (row) => {
              const why = odtRowRefusal(rows, row);
              if (why === null) return null;
              if (why === 'there is no such row') return t('Put the cursor in a row of a table first.');
              if (why === 'the row has no cells') return t('This row has no cells for a new row to be made from.');
              if (why === 'the table is wider than this program follows') {
                return t('This table is wider than this program follows — a new row cannot be added to it here.');
              }
              if (why === 'the row stands for several rows') {
                return t('This row stands for several identical rows in the file — a new row cannot go among them.');
              }
              if (why === 'the table is written in a way this program does not follow') {
                return t('This table is written in a way this program does not follow — a new row cannot be added to it here.');
              }
              return t('A new row can only go into a table in the body of the document — not into one in a header, a text box or a content control.');
            },
            anchorAt: (row) => {
              const span = rows[row];
              return span ? anchorOdtRow(rows, span).index : row;
            },
            shapeAt: (row) => {
              const span = rows[row];
              return span ? odtRowShape(anchorOdtRow(rows, span)) : [];
            },
            mergeRefusalAt: (row, from, count) => {
              const why = odtMergeRefusal(xml, rows, { row, from, count });
              if (why === null) return null;
              if (why === 'a merge takes two cells at least') return t('Select two cells or more of one row to merge them.');
              if (why === 'the row has no such cells') return t('This row does not have those cells.');
              if (why === 'a place between them is part of a merge going down') {
                return t('These cells are not next to each other in the file — one between them is part of a merge going down.');
              }
              if (why === 'a cell holds a table') {
                return t('One of these cells holds a table of its own — cells holding a table are not merged here.');
              }
              if (why === 'a cell stands for several cells') {
                return t('One of these cells stands for several identical cells in the file, which does not say which of them is meant.');
              }
              if (why === 'a cell already merged down cannot be merged across') {
                return t('One of these cells is merged down the table already — merging it across is not done here.');
              }
              if (why === 'a tracked change is recorded on a cell') {
                return t('A tracked change is recorded on one of these cells — merging them would claim the same reviewer did it.');
              }
              if (why === 'there is no such row') return t('Select cells in a row of a table first.');
              if (why === 'the table is wider than this program follows') {
                return t('This table is wider than this program follows — its cells cannot be merged here.');
              }
              if (why === 'the row stands for several rows') {
                return t('This row stands for several identical rows in the file — its cells cannot be merged here.');
              }
              if (why === 'the table is written in a way this program does not follow') {
                return t('This table is written in a way this program does not follow — its cells cannot be merged here.');
              }
              return t('Cells can only be merged in a table in the body of the document — not in one in a header, a text box or a content control.');
            },
          }
        : undefined,
  };
}
