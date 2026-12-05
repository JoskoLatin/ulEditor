/**
 * The links of a worksheet: to the web, and to another cell of the workbook.
 *
 * A cell does not know it is one. The sheet lists its links at the end, by the
 * range they lie over, and the address of each is in a part of its own — so a
 * reader that stops at the cells shows a list of shops as a list of words. A
 * formula can be a link as well, and says so itself: `HYPERLINK("…";"…")`.
 *
 * An `.ods` keeps the link in the cell, as a `text:a` (`odfLink`), and an `.xls` in an
 * HLINK record after the cells (`xls.ts`); both come here to be laid over their cells.
 *
 * The address comes from the file. Whether it is opened is decided as for every
 * link in the program (`opensOutside`, and Rust behind it).
 *
 * One address can be given to every link of a sheet, and one formula to every cell of
 * a range. So nothing is done to a text longer than it can be, and to none of them
 * more than once: a file of 4 KB stopped the window for forty seconds.
 */

import { MAX_URL, describeUrl, opensOutside, readUrl } from '@uleditor/plugin-sdk';

import { parseA1 } from './formula.js';

/** Where a link leads: out, or to a cell — on this sheet where none is named. */
export type CellLink =
  | { url: string; place?: undefined }
  | { url?: undefined; place: { sheet: string | null; row: number; col: number } };

/** A cell by its row and column, both from 0. */
interface At {
  row: number;
  col: number;
}

/** One `<hyperlink>` as it stands in the sheet, or an `.xls` HLINK record. */
export interface RawLink {
  /** `B5:C9` in an `.xlsx`; the corners themselves where a format counts them. */
  ref: string | { from: At; to: At };
  /** The relationship that holds the address. */
  id: string | null;
  /** The address itself, where a format keeps it in the link and not apart. */
  address?: string;
  /** The place inside what it leads to. */
  location: string | null;
}

/**
 * How many cells of a workbook can be links; Excel allows 65,530 links on a sheet. One
 * of them can lie over a whole column, and a file can have as many sheets as it likes.
 */
export const MOST_LINKS = 200_000;

/** An address as a click follows it, whether one does, and what is said of it. */
interface Outside {
  url: string;
  opens: boolean;
  label: string;
}

const outside = new WeakMap<CellLink, Outside>();

/** Where a link to the web leads. Worked out when it is first drawn: few of them ever are. */
export function outsideOf(link: CellLink & { url: string }): Outside {
  let known = outside.get(link);
  if (!known) {
    const url = readUrl(link.url);
    const opens = url.length <= MAX_URL && opensOutside(url);
    // One that is not opened is kept only as it is said: read, it can be nine times as long.
    outside.set(link, (known = { url: opens ? url : '', opens, label: opens ? url : describeUrl(url) }));
  }
  return known;
}

/** A sheet is called by at most 31 characters, in quotes, with every one of them doubled. */
const LONGEST_NAME = 64;

/** `'My sheet'!B5`, `Sheet2!$B$5:$C$9` or `B5`; null for a name, which is not looked up. */
function placeOf(location: string): CellLink | null {
  const bare = location.replace(/^#/, '');
  const cut = bare.lastIndexOf('!');
  const cell = parseA1(bare.slice(cut + 1).split(':')[0]!.trim());
  if (!cell) return null;
  if (cut < 0) return { place: { sheet: null, ...cell } };
  const name = bare.slice(0, cut).trim();
  if (name.length > LONGEST_NAME) return null;
  const quoted = /^'(.*)'$/s.exec(name);
  return { place: { sheet: quoted ? quoted[1]!.replace(/''/g, "'") : name, ...cell } };
}

function linkTo(address: string, location = ''): CellLink | null {
  const target = address.trim();
  if (!target || target.startsWith('#')) return placeOf(target || location);
  return { url: location ? `${target}#${location.replace(/^#/, '')}` : target };
}

/**
 * The link of an OpenDocument cell: `xlink:href` of the first `text:a` in it.
 *
 * A place there is `#'Ana''s list'.B200`, or `#B1` on the same sheet: a dot where
 * Excel has an exclamation mark, and the sheet's name quoted the same way.
 */
export function odfLink(href: string): CellLink | null {
  if (href.length > MAX_URL) return null;
  const target = href.trim();
  if (!target.startsWith('#')) return linkTo(target);
  const first = target.slice(1).split(':')[0]!.replace(/\$/g, '');
  const dot = first.lastIndexOf('.');
  return placeOf(dot < 0 ? first : `${first.slice(0, dot)}!${first.slice(dot + 1)}`);
}

/** The link a formula makes of its cell, where the address is written in it and not worked out. */
export function linkInFormula(formula: string): CellLink | null {
  const found = /^\s*HYPERLINK\(\s*"((?:[^"]|"")*)"\s*[,;)]/i.exec(formula);
  return found ? linkTo(found[1]!.replace(/""/g, '"')) : null;
}

/**
 * The links by cell, keyed as the cells are. `budget.links` is how many more the workbook can
 * have, and is below zero when there were too many.
 *
 * The first one over a cell counts, as it does in Excel. One that leads nowhere
 * this can follow — a name, an address too long to be one — is no link at all:
 * blue words that do nothing would be worse than plain ones.
 */
export function readLinks(
  raw: RawLink[],
  addressOf: (id: string) => string | undefined,
  sheet: { rows: number; cols: number },
  budget: { links: number },
): Map<string, CellLink> {
  const links = new Map<string, CellLink>();
  const known = new Map<string, Map<string, CellLink | null>>();
  for (const { ref, id, location, address: written } of raw) {
    const address = written ?? ((id && addressOf(id)) || '');
    // Before they are looked up: long texts of one length all land in one place of a Map.
    if (address.length > MAX_URL || (location?.length ?? 0) > MAX_URL) continue;
    // Not used where the address is a place itself, and not to make each of them another.
    const place = address.trimStart().startsWith('#') ? '' : (location ?? '');
    let there = known.get(address);
    if (!there) known.set(address, (there = new Map()));
    let link = there.get(place);
    if (link === undefined) there.set(place, (link = linkTo(address, place)));
    if (!link) continue;

    let from: At | null;
    let to: At | null;
    if (typeof ref === 'string') {
      const [first, last] = ref.split(':');
      from = parseA1(first ?? '');
      to = last === undefined ? from : parseA1(last);
    } else ({ from, to } = ref);
    if (!from || !to) continue;
    // Only where the sheet has cells: a link over a whole column is mostly over nothing.
    const bottom = Math.min(Math.max(from.row, to.row), sheet.rows - 1);
    const right = Math.min(Math.max(from.col, to.col), sheet.cols - 1);
    const left = Math.min(from.col, to.col);
    // Past the last column there is nothing to count, and a million rows to go through for it.
    if (left > right) continue;
    for (let row = Math.min(from.row, to.row); row <= bottom; row++) {
      for (let col = left; col <= right; col++) {
        if (budget.links-- <= 0) return links;
        const key = `${row},${col}`;
        if (!links.has(key)) links.set(key, link);
      }
    }
  }
  return links;
}

/** Excel's own limit, which a workbook written here keeps to. */
export const MOST_ON_A_SHEET = 65_530;

/**
 * Whether a link goes into a workbook this program writes: a place in it, or an address
 * it would open itself. A path to a file or a share leads Excel to send who is asking,
 * and a written file has no mark of where it came from to make Excel ask first.
 */
export function carried(link: CellLink): boolean {
  return link.url === undefined || outsideOf(link).opens;
}
