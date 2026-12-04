/**
 * The links a PDF page carries: to the web, and to another place in the document.
 *
 * pdf.js paints the page, and a link is not paint — it is an annotation saying
 * "this rectangle leads there". Nothing is drawn for it, so without a layer of
 * our own a blue underlined word is a picture of a link.
 *
 * The address comes from the file, which is to say from anybody. Only what
 * pdf.js itself accepted as an address is taken (`url`, never `unsafeUrl`), and
 * opening one stays where every other link in the program is opened: the shell
 * sends `https` to the browser, and on the desktop Rust decides whether to ask
 * first (ADR 0005).
 */

import type { Rect } from './annotations.js';

/** Where a link leads within the document, as pdf.js hands it over. */
export type Destination = string | unknown[];

export interface PdfLink {
  rect: Rect;
  url: string | null;
  dest: Destination | null;
}

interface RawLink {
  subtype?: string;
  annotationFlags?: unknown;
  rect?: unknown;
  url?: unknown;
  dest?: unknown;
}

/** More than any page a person made holds; a file built to choke the page holds more. */
const MAX_LINKS = 2000;

/** Longer than any address somebody means to be followed. A page of links each a
 *  few hundred thousand characters long held the window for seconds per zoom. */
const MAX_URL = 2048;

/** Hidden and NoView: the file says the link is not on the screen, and pdf.js
 *  hands it over all the same. One of those over a whole page took every click. */
const NOT_ON_SCREEN = 2 | 32;

export function linksFrom(raw: unknown[]): PdfLink[] {
  const out: PdfLink[] = [];
  for (const item of raw as RawLink[]) {
    if (out.length >= MAX_LINKS) break;
    if (item.subtype !== 'Link') continue;
    if (Number(item.annotationFlags) & NOT_ON_SCREEN) continue;

    const rect = item.rect;
    if (!Array.isArray(rect) || rect.length < 4) continue;
    const [x1, y1, x2, y2] = rect.map(Number) as [number, number, number, number];
    if (![x1, y1, x2, y2].every(Number.isFinite) || x1 === x2 || y1 === y2) continue;

    const url = typeof item.url === 'string' && item.url ? item.url : null;
    if (url && url.length > MAX_URL) continue;
    const dest = typeof item.dest === 'string' || Array.isArray(item.dest) ? item.dest : null;
    if (!url && !dest) continue;

    out.push({
      rect: { x: Math.min(x1, x2), y: Math.min(y1, y2), width: Math.abs(x2 - x1), height: Math.abs(y2 - y1) },
      url,
      dest,
    });
  }
  return out;
}

/**
 * Whether a click may take the person there: `https`, and nothing in front of
 * the host. `https://github.com@evil.example/` leads to evil.example, and the
 * part before the `@` is there to be read as the site. Rust refuses it as well
 * (`trust::link`); in a browser this is the only place that does.
 */
export function opensOutside(url: string): boolean {
  try {
    const { protocol, username, password } = new URL(url);
    return protocol === 'https:' && !username && !password;
  } catch {
    return false;
  }
}

/** An address as it is shown to a person: the site first, and a cut that says it is one. */
export function describeUrl(url: string): string {
  const short = url.length > 160 ? `${url.slice(0, 160)}…` : url;
  try {
    const { host } = new URL(url);
    return host ? `${host} — ${short}` : short;
  } catch {
    return short;
  }
}

/**
 * The point a destination names, in PDF coordinates, or null where it names only
 * a page. A destination is `[page, how, …numbers]`, and which number is the
 * height depends on the `how`.
 */
export function pointOf(dest: unknown[]): { x: number; y: number } | null {
  const how = (dest[1] as { name?: string } | undefined)?.name;
  const at = how === 'XYZ' ? 3 : how === 'FitH' || how === 'FitBH' ? 2 : how === 'FitR' ? 5 : -1;
  const y = at > 0 ? dest[at] : null;
  if (typeof y !== 'number' || !Number.isFinite(y)) return null;
  const x = how === 'XYZ' || how === 'FitR' ? dest[2] : 0;
  return { x: typeof x === 'number' && Number.isFinite(x) ? x : 0, y };
}
