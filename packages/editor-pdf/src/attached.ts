/**
 * The other copies of a deleted text.
 *
 * Taking the glyphs out of the content stream is not the end of it. The same
 * words are written in a PDF in places nobody looks at: the address of the link
 * over them (`mailto:` and the whole address), the comment a highlight keeps with
 * the words it marks, the replacement text a reader copies instead of the glyphs
 * (`/ActualText`, `/Alt`, `/E` — in the stream and again in the structure tree),
 * and objects nothing points at any more, left by an earlier save.
 *
 * Everything here belongs to [`redact.ts`](./redact.ts) and runs only on a page
 * whose text was really removed. Taking out a whole page ([`pages.ts`](./pages.ts))
 * borrows a little of it.
 */

import {
  PDFArray,
  PDFDict,
  PDFHexString,
  PDFInvalidObject,
  PDFName,
  PDFNull,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  PDFStream,
  PDFString,
} from 'pdf-lib';
import type { PDFDocument, PDFObject, PDFPage } from 'pdf-lib';
import { t } from '@uleditor/i18n';

import type { Point, Rect } from './annotations.js';
import { decoded, mayDrawText } from './content.js';

const name = (value: string) => PDFName.of(value);

/** What a reader takes instead of the glyphs, and a title made from them. */
const REPLACEMENTS = ['ActualText', 'Alt', 'E', 'T', 'Phoneme'];

const TEXT_MARKUP = new Set(['/Highlight', '/Underline', '/StrikeOut', '/Squiggly']);

/** What draws words of its own over the page, out of reach of everything that reads the page. */
const DRAWN_OVER = new Set(['/Widget', '/FreeText', '/Stamp', '/Watermark', '/Redact']);

/** Any other annotation can be given a picture of its own, and that picture words. */
function looksLikeWords(annot: PDFDict): boolean {
  const looks = annot.lookup(name('AP'));
  const normal = looks instanceof PDFDict ? looks.lookup(name('N')) : undefined;
  if (normal instanceof PDFDict) return normal.keys().some((key) => mayDrawText(normal.lookup(key)));
  return mayDrawText(normal);
}

/* ── what lies over the text ─────────────────────────────────────────── */

function numbersOf(object: PDFObject | undefined): number[] {
  if (!(object instanceof PDFArray)) return [];
  const out: number[] = [];
  for (let i = 0; i < object.size(); i++) {
    const item = object.lookup(i);
    if (item instanceof PDFNumber) out.push(item.asNumber());
  }
  return out;
}

function boxOf(points: number[]): Rect | null {
  const xs = points.filter((_, i) => i % 2 === 0);
  const ys = points.filter((_, i) => i % 2 === 1);
  if (xs.length < 2 || ys.length < 2) return null;
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

const holds = (box: Rect, p: Point): boolean =>
  p.x >= box.x && p.x <= box.x + box.width && p.y >= box.y && p.y <= box.y + box.height;

/**
 * Whether an area takes in a link, by more than the touch of an edge.
 *
 * A link's rectangle is drawn around its line with air to spare, so the one a
 * line below reaches a little into an area dragged over this line. A point of
 * that is given — and no more than a quarter of a small link.
 */
function takesIn(area: Rect, link: Rect): boolean {
  const dx = Math.min(1, link.width / 4);
  const dy = Math.min(1, link.height / 4);
  return (
    area.x < link.x + link.width - dx &&
    link.x + dx < area.x + area.width &&
    area.y < link.y + link.height - dy &&
    link.y + dy < area.y + area.height
  );
}

/**
 * The positions in a page's `/Annots` of what goes with the text: every link the
 * areas take in or that lies over a removed glyph, and every highlight, underline
 * or strike over one.
 */
export function attachedTo(page: PDFPage, areas: Rect[], removed: Point[]): number[] {
  const annots = page.node.lookup(name('Annots'));
  if (!(annots instanceof PDFArray)) return [];

  const out: number[] = [];
  for (let i = 0; i < annots.size(); i++) {
    const annot = annots.lookup(i);
    if (!(annot instanceof PDFDict)) continue;
    const subtype = String(annot.lookup(name('Subtype')) ?? '');
    const rect = boxOf(numbersOf(annot.lookup(name('Rect'))).slice(0, 4));

    if (subtype === '/Link') {
      if (rect && (areas.some((area) => takesIn(area, rect)) || removed.some((p) => holds(rect, p)))) out.push(i);
      continue;
    }

    if (TEXT_MARKUP.has(subtype)) {
      /* By its pieces where it has them: the rectangle of a highlight over three
         lines also holds words it does not mark. */
      const quads = numbersOf(annot.lookup(name('QuadPoints')));
      const boxes: Rect[] = [];
      for (let q = 0; q + 8 <= quads.length; q += 8) {
        const box = boxOf(quads.slice(q, q + 8));
        if (box) boxes.push(box);
      }
      if (boxes.length === 0 && rect) boxes.push(rect);
      if (removed.some((p) => boxes.some((box) => holds(box, p)))) out.push(i);
    }
  }
  return out;
}

/**
 * Whether something over the areas draws words that deleting from the page would
 * not reach: the value of a form field, a text box, a stamp.
 *
 * `gone` are the ones the person has already taken out, by object, which a save
 * removes before it deletes anything.
 */
export function coveredByOwnText(page: PDFPage, areas: Rect[], gone: ReadonlySet<string> = new Set()): boolean {
  const annots = page.node.lookup(name('Annots'));
  if (!(annots instanceof PDFArray)) return false;
  return annots.asArray().some((entry, i) => {
    const annot = annots.lookup(i);
    if (!(annot instanceof PDFDict)) return false;
    if (entry instanceof PDFRef && gone.has(`${entry.objectNumber}R${entry.generationNumber || ''}`)) return false;
    const rect = boxOf(numbersOf(annot.lookup(name('Rect'))).slice(0, 4));
    if (rect === null || !areas.some((area) => takesIn(area, rect))) return false;
    return DRAWN_OVER.has(String(annot.lookup(name('Subtype')) ?? '')) || looksLikeWords(annot);
  });
}

/** The addresses an annotation's actions lead to, the ones after the first included. */
function addressesOf(annot: PDFDict): string[] {
  const out: string[] = [];
  const seen = new Set<PDFObject>();
  const queue: (PDFObject | undefined)[] = [annot.lookup(name('A')), annot.lookup(name('PA'))];
  while (queue.length > 0) {
    const action = queue.pop();
    if (!action || seen.has(action)) continue;
    seen.add(action);
    if (action instanceof PDFArray) {
      for (let i = 0; i < action.size(); i++) queue.push(action.lookup(i));
      continue;
    }
    if (!(action instanceof PDFDict)) continue;
    const uri = action.lookup(name('URI'));
    if (uri instanceof PDFString || uri instanceof PDFHexString) out.push(uri.decodeText());
    queue.push(action.lookup(name('Next')));
  }
  return out;
}

/**
 * Takes the annotations at the given positions off the page and out of the file.
 *
 * The object itself is deleted and not only unlinked: a tagged document points at
 * its links from the structure tree as well, and would keep it alive. A highlight
 * takes its popup along, which is where its comment is shown from, and the replies
 * to it — and nothing else, whatever the file says its popup is.
 */
export function detach(
  doc: PDFDocument,
  page: PDFPage,
  positions: number[],
): { refs: PDFRef[]; addresses: string[] } {
  const annots = page.node.lookup(name('Annots'));
  if (!(annots instanceof PDFArray) || positions.length === 0) return { refs: [], addresses: [] };

  const going = new Set(positions);
  const refs = new Set<PDFRef>();
  const addresses: string[] = [];
  for (const i of going) {
    const entry = annots.get(i);
    const annot = annots.lookup(i);
    if (entry instanceof PDFRef) refs.add(entry);
    if (!(annot instanceof PDFDict)) continue;
    addresses.push(...addressesOf(annot));
    const popup = annot.get(name('Popup'));
    if (popup instanceof PDFRef && isPopup(doc.context.lookup(popup))) refs.add(popup);
  }

  /* What goes with each object: the object itself wherever it is listed, its popup
     and the replies to it. */
  const tied = new Map<PDFRef, number[]>();
  annots.asArray().forEach((entry, i) => {
    const dict = annots.lookup(i);
    if (!(dict instanceof PDFDict)) return;
    for (const ref of [entry, dict.get(name(isPopup(dict) ? 'Parent' : 'IRT'))]) {
      if (!(ref instanceof PDFRef)) continue;
      const list = tied.get(ref);
      if (list) list.push(i);
      else tied.set(ref, [i]);
    }
  });
  // A reply can have replies of its own: a set gives out what is added to it on the way.
  for (const ref of refs) {
    for (const i of tied.get(ref) ?? []) {
      going.add(i);
      const entry = annots.get(i);
      if (entry instanceof PDFRef) refs.add(entry);
    }
  }
  const kept = annots.asArray().filter((_, i) => !going.has(i));
  page.node.set(name('Annots'), doc.context.obj(kept));
  for (const ref of refs) doc.context.delete(ref);
  return { refs: [...refs], addresses };
}

const isPopup = (object: PDFObject | undefined): boolean =>
  object instanceof PDFDict && String(object.lookup(name('Subtype')) ?? '') === '/Popup';

/** How many links in the document still lead to one of the addresses. */
export function linksLeadingTo(doc: PDFDocument, addresses: Set<string>): number {
  if (addresses.size === 0) return 0;
  let count = 0;
  for (const page of doc.getPages()) {
    const annots = page.node.lookup(name('Annots'));
    if (!(annots instanceof PDFArray)) continue;
    for (let i = 0; i < annots.size(); i++) {
      const annot = annots.lookup(i);
      if (annot instanceof PDFDict && addressesOf(annot).some((address) => addresses.has(address))) count++;
    }
  }
  return count;
}

/* ── the replacement text ────────────────────────────────────────────── */

/** Takes the replacement text out of a dictionary — and what is said in words among its attributes. */
export function dropReplacements(dict: PDFDict): void {
  for (const key of REPLACEMENTS) dict.delete(name(key));
  const raw = dict.lookup(name('A'));
  for (const attributes of raw instanceof PDFArray ? raw.asArray().map((_, i) => raw.lookup(i)) : [raw]) {
    if (!(attributes instanceof PDFDict)) continue;
    for (const key of ['Summary', 'Short']) attributes.delete(name(key));
    if (attributes.lookup(name('O')) === name('UserProperties')) attributes.delete(name('P'));
  }
}

/**
 * Takes the replacement text out of the structure tree, wherever it stands for
 * something that was removed: on the element that holds it, and on every one
 * above, since an element's replacement speaks for all that is under it.
 *
 * Walked from the top down and not through `/ParentTree`, which a file can have
 * wrong or not at all without any reader minding.
 */
export function scrubStructure(
  doc: PDFDocument,
  content: Map<PDFRef, Set<number>>,
  annotations: Set<PDFRef>,
): void {
  const root = doc.catalog.lookup(name('StructTreeRoot'));
  if (!(root instanceof PDFDict)) return;

  interface Node {
    dict: PDFDict;
    page: PDFRef | null;
  }
  /** What each element hangs under; a file can hang one in two places. */
  const above = new Map<PDFDict, PDFDict[]>();
  const touched = new Set<PDFDict>();
  const scrub = (node: Node) => touched.add(node.dict);

  const seen = new Set<PDFDict>([root]);
  const stack: Node[] = [{ dict: root, page: null }];
  /* As many children looked at as a tree of this file could have, and some: one
     list shared by thousands of elements was gone through by each of them, for
     minutes and a gigabyte (the review of card 720). */
  let left = 4 * (doc.context.largestObjectNumber + 1) + 10_000;
  while (stack.length > 0) {
    const node = stack.pop()!;
    const raw = node.dict.lookup(name('K'));
    const kids = raw instanceof PDFArray ? raw.asArray().map((_, i) => raw.lookup(i)) : [raw];
    left -= kids.length;
    if (left < 0) throw new Error(t('The structure of this document is too tangled to change safely.'));

    for (const kid of kids) {
      if (kid instanceof PDFNumber) {
        if (node.page && content.get(node.page)?.has(kid.asNumber())) scrub(node);
        continue;
      }
      if (!(kid instanceof PDFDict)) continue;

      const own = kid.get(name('Pg'));
      const page = own instanceof PDFRef ? own : node.page;

      const object = kid.get(name('Obj'));
      if (object instanceof PDFRef) {
        if (annotations.has(object)) scrub(node);
        continue;
      }
      const mcid = kid.lookup(name('MCID'));
      if (mcid instanceof PDFNumber) {
        if (page && content.get(page)?.has(mcid.asNumber())) scrub(node);
        continue;
      }
      const parents = above.get(kid);
      if (parents) parents.push(node.dict);
      else above.set(kid, [node.dict]);
      if (seen.has(kid)) continue;
      seen.add(kid);
      stack.push({ dict: kid, page });
    }
  }

  // A set gives out what is added to it on the way, so this goes up to the top.
  for (const dict of touched) {
    dropReplacements(dict);
    for (const parent of above.get(dict) ?? []) touched.add(parent);
  }
}

/* ── the words elsewhere ─────────────────────────────────────────────── */

export type Elsewhere = 'properties' | 'bookmarks' | 'comments';

/**
 * Where else in the document some of the words are — places that speak for the
 * whole of it and are nobody's copy of this one line: its title, its bookmarks,
 * a comment somebody wrote. They are not touched, and that has to be said.
 */
export function wordsElsewhere(doc: PDFDocument, words: Set<string>): Elsewhere[] {
  if (words.size === 0) return [];
  const says = (text: string) => {
    const lower = text.toLowerCase().replace(/\s+/g, ' ');
    return [...words].some((word) => lower.includes(word));
  };
  const textIn = (object: PDFObject | undefined) =>
    object instanceof PDFString || object instanceof PDFHexString ? object.decodeText() : '';
  const found: Elsewhere[] = [];

  const info = doc.context.lookup(doc.context.trailerInfo.Info);
  const properties = info instanceof PDFDict ? info.keys().map((key) => textIn(info.lookup(key))) : [];
  const metadata = doc.catalog.lookup(name('Metadata'));
  if (metadata instanceof PDFRawStream) {
    try {
      properties.push(new TextDecoder().decode(decoded(metadata)));
    } catch {
      // Metadata nothing can unpack says nothing to anybody else either.
    }
  }
  if (properties.some(says)) found.push('properties');

  const outlines = doc.catalog.lookup(name('Outlines'));
  const seen = new Set<PDFObject>();
  const stack: (PDFObject | undefined)[] = [outlines];
  let titled = false;
  while (stack.length > 0 && !titled) {
    const item = stack.pop();
    if (!(item instanceof PDFDict) || seen.has(item)) continue;
    seen.add(item);
    titled = says(textIn(item.lookup(name('Title'))));
    stack.push(item.lookup(name('First')), item.lookup(name('Next')));
  }
  if (titled) found.push('bookmarks');

  const commented = doc.getPages().some((page) => {
    const annots = page.node.lookup(name('Annots'));
    if (!(annots instanceof PDFArray)) return false;
    return annots.asArray().some((_, i) => {
      const annot = annots.lookup(i);
      return annot instanceof PDFDict && says(textIn(annot.lookup(name('Contents'))));
    });
  });
  if (commented) found.push('comments');
  return found;
}

/* ── a picture of the pages ──────────────────────────────────────────── */

/**
 * Takes out what the document says of itself where that has a picture in it.
 *
 * Programs for layout put one of the first page there, in letters, big enough to be
 * recognised, and pictures of what was placed on the others. What is said in words —
 * the title, the author — is also in the properties, which stay. Metadata that
 * cannot be read goes as well: there is no telling what is in it.
 */
export function dropPictures(doc: PDFDocument): void {
  const metadata = doc.catalog.lookup(name('Metadata'));
  if (!metadata) return;
  try {
    if (doc.context.trailerInfo.Encrypt || !(metadata instanceof PDFRawStream)) throw new Error('cannot be read');
    // Written in two bytes a letter, every other one is empty.
    const text = new TextDecoder('latin1').decode(decoded(metadata).filter((byte) => byte !== 0));
    if (!/thumbnail|gimg|pantry/i.test(text)) return;
  } catch {
    // Then it goes.
  }
  doc.catalog.delete(name('Metadata'));
}

/* ── what nothing points at ──────────────────────────────────────────── */

/**
 * What something pdf-lib could not parse points at, read off its bytes. It is written
 * back as it was, and other readers may well make it out.
 */
export function refsIn(object: PDFInvalidObject): PDFRef[] {
  const raw = new Uint8Array(object.sizeInBytes());
  object.copyBytesInto(raw, 0);
  const found = new TextDecoder('latin1').decode(raw).matchAll(/(?<!\d)(\d{1,10})\s+(\d{1,5})\s+R\b/g);
  return Array.from(found, ([, number, generation]) => PDFRef.of(Number(number), Number(generation)));
}

/**
 * Deletes every object the document no longer reaches.
 *
 * pdf-lib writes out whatever it read, reached or not. A stream of the page as it
 * was, an action whose link is gone, a version from before somebody else's edit:
 * no reader draws them, and any tool that unpacks a PDF prints them.
 *
 * What still points at something that is not there is made to point at nothing,
 * which is what it means already. Left as it was, the number would be free for the
 * next object written, and the link would lead to that.
 */
export function dropUnreachable(doc: PDFDocument): number {
  const { context } = doc;
  const { Root, Info, Encrypt, ID } = context.trailerInfo;

  const isNowhere = (value: PDFObject) => value instanceof PDFRef && !context.lookup(value);
  const reached = new Set<PDFRef>();
  const stack: PDFObject[] = [Root, Info, Encrypt, ID].filter((o): o is PDFObject => !!o);
  while (stack.length > 0) {
    const object = stack.pop()!;
    if (object instanceof PDFRef) {
      if (reached.has(object)) continue;
      reached.add(object);
      const target = context.lookup(object);
      if (target) stack.push(target);
    } else if (object instanceof PDFDict) {
      for (const [key, value] of object.entries()) {
        if (isNowhere(value)) object.delete(key);
        else stack.push(value);
      }
    } else if (object instanceof PDFArray) {
      object.asArray().forEach((value, i) => {
        if (isNowhere(value)) object.set(i, PDFNull);
        else stack.push(value);
      });
    } else if (object instanceof PDFStream) {
      stack.push(object.dict);
    } else if (object instanceof PDFInvalidObject) {
      for (const ref of refsIn(object)) stack.push(ref);
    }
  }

  let dropped = 0;
  for (const [ref] of context.enumerateIndirectObjects()) {
    if (reached.has(ref)) continue;
    context.delete(ref);
    dropped++;
  }
  return dropped;
}
