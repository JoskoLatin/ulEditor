/**
 * Deleting text from a document — genuinely, not by covering it up.
 *
 * A black rectangle over text is not deletion: the text stays in the content
 * stream and comes back out through selection, copying, or any tool that reads
 * PDF. That is the mistake that has repeatedly published other people's secrets,
 * and the reason this code exists.
 *
 * Here the glyphs are **removed from the operators that draw them**, and the
 * space they occupied is made up with an offset in the `TJ` array — so the rest
 * of the line stays exactly where it was.
 *
 * The words are also written where nobody sees them — the address of the link over
 * them, the text a reader copies in place of the glyphs, objects left behind by an
 * earlier save. Those go with them; [`attached.ts`](./attached.ts) knows where.
 *
 * When it cannot be guaranteed that everything was removed, nothing is changed
 * and the reason is reported. A redaction that quietly misses part of the text
 * is worse than none at all: the user believes the job is done and sends the
 * document on.
 */

import { PDFDocument, PDFName } from 'pdf-lib';
import type { PDFPage, PDFRef } from 'pdf-lib';
import { t } from '@uleditor/i18n';

import type { Point, Rect } from './annotations.js';
import {
  attachedTo,
  coveredByOwnText,
  detach,
  dropPictures,
  dropReplacements,
  dropUnreachable,
  linksLeadingTo,
  scrubStructure,
  wordsElsewhere,
  type Elsewhere,
} from './attached.js';
import {
  pageContentOrNothing,
  writesInTheGiven,
  type Glyph,
  type MarkedContent,
  type Obstacle,
  type TextOperation,
} from './content.js';
import { forgetFonts, hasAttachments } from './pages.js';
import { adjustmentFor, hexOf, replaceContents, round, splice } from './stream.js';
import type { StandardWidths } from './text.js';

export interface Redaction {
  id: string;
  /** The page in the SOURCE document, 1-based. */
  page: number;
  /** The area in the page's user space. */
  rect: Rect;
  /**
   * Already carried out in the saved file.
   *
   * The mark stays in the list because every save is built from the **untouched**
   * source: the redaction is therefore repeated with the same outcome, and
   * removing the mark brings the text back. That is what makes undo genuinely
   * possible even after a save.
   */
  applied?: boolean;
  /**
   * New text is coming to this spot.
   *
   * The on-screen mark is therefore opaque, so the old and new lines are not seen
   * through one another before saving. For a plain deletion nothing is covered
   * **on purpose** — there it matters to see what is going away.
   */
  replaced?: boolean;
}

export interface RedactionResult {
  bytes: Uint8Array;
  /** How many glyphs were actually removed. */
  removed: number;
  /** How many links and highlights went with them. */
  detached: number;
  /** How many links still lead to an address that went with a removed one. */
  sameAddress: number;
  /** Where else in the document words that were removed are still written. */
  elsewhere: Elsewhere[];
  /** Whether the document carries files, which can say the same and are not looked into. */
  attachments: boolean;
  /** The pages that could not be cleaned, with the reason. */
  refused: { page: number; reason: string }[];
}

/** Whether the rectangles overlap by area rather than merely at an edge. */
function overlaps(a: Rect, b: Rect): boolean {
  return (
    a.x < b.x + b.width &&
    b.x < a.x + a.width &&
    a.y < b.y + b.height &&
    b.y < a.y + a.height
  );
}

/**
 * Whether a glyph falls inside the area — by its centre, not by contact.
 *
 * Glyphs in a line touch at their edges, so an "any contact" rule would let a
 * hand-drawn rectangle swallow the neighbouring letter too: being half a point
 * off while dragging is normal, a quietly lost letter is not.
 *
 * Safety does not suffer for it. A glyph whose centre lies outside the rectangle
 * is mostly outside it, so the user can see it stayed — nothing is hidden under
 * anything, because no rectangle is drawn over what was removed.
 */
function covers(rect: Rect, box: Rect): boolean {
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  return x >= rect.x && x <= rect.x + rect.width && y >= rect.y && y <= rect.y + rect.height;
}

const centreOf = (box: Rect): Point => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 });

/**
 * The areas whose links go too.
 *
 * Not where a line is only written anew: the link and the highlight over it are
 * meant to stay, as they do when the line is retyped in the document's own font.
 * That is editing, and what it promises is the new line and not the end of the old.
 */
const clearing = (redactions: { rect: Rect; replaced?: boolean }[]): Rect[] =>
  redactions.filter((r) => !r.replaced).map((r) => r.rect);

/**
 * Rewrites one operator without the removed glyphs.
 *
 * The output is always `TJ`, whatever the input was: `TJ` is the only form that
 * carries offsets alongside strings, and the offset is what holds the rest of the
 * line in place. The `'` and `"` operators also carry a move to the next line, so
 * that is emitted separately.
 */
function rewrite(operation: TextOperation, doomed: Set<Glyph>): string {
  const pieces: string[] = [];
  let pendingAdjust = 0;
  let run: Uint8Array[] = [];

  const flushRun = () => {
    if (run.length === 0) return;
    const total = run.reduce((sum, part) => sum + part.length, 0);
    const merged = new Uint8Array(total);
    let at = 0;
    for (const part of run) {
      merged.set(part, at);
      at += part.length;
    }
    pieces.push(hexOf(merged));
    run = [];
  };

  const flushAdjust = () => {
    if (pendingAdjust === 0) return;
    flushRun();
    pieces.push(String(round(pendingAdjust)));
    pendingAdjust = 0;
  };

  for (const part of operation.parts) {
    if (part.kind === 'adjust') {
      flushRun();
      pendingAdjust += part.value;
      continue;
    }

    for (const glyph of part.glyphs) {
      if (doomed.has(glyph)) {
        pendingAdjust += adjustmentFor(glyph.advance, operation);
        continue;
      }
      flushAdjust();
      run.push(glyph.bytes);
    }
  }

  flushAdjust();
  flushRun();

  const array = `[${pieces.join(' ')}] TJ`;

  switch (operation.operator) {
    case "'":
      return `T* ${array}`;
    case '"':
      return `${round(operation.wordSpacing)} Tw ${round(operation.charSpacing)} Tc T* ${array}`;
    default:
      return array;
  }
}

/**
 * What stands in the way on this page before its content is even read.
 *
 * An encrypted document is read here without its key. Its streams are noise, or —
 * where they were not packed — a page with no text on it, and a page with no text
 * is one whose deletion succeeds.
 *
 * `rects` are the areas to be cleared. A line written anew is not asked about what
 * lies over it: the new one is drawn all the same, and refusing the old one would
 * leave both.
 */
function outOfReach(page: PDFPage, rects: Rect[], gone?: ReadonlySet<string>): string | null {
  if (page.doc.context.trailerInfo.Encrypt) return t('the document is encrypted');
  if (coveredByOwnText(page, rects, gone)) return t('a form field, a text box or a stamp lies over it');
  return null;
}

/**
 * The words that were removed, as far as the font says which letters they were.
 *
 * Only the ones that mean something on their own: five letters, or four with a
 * digit among them. Shorter ones are in every title there is — but not two with
 * capitals side by side, which is how a short name is written.
 */
function wordsOf(glyphs: { glyph: Glyph; operation: TextOperation }[]): string[] {
  let text = '';
  let last: Glyph | null = null;
  for (const { glyph, operation } of glyphs) {
    /* A line can be drawn a letter at a time: the gap says where a word ends. */
    const apart =
      last !== null &&
      (Math.abs(glyph.box.y - last.box.y) > last.box.height / 2 ||
        Math.abs(glyph.box.x - (last.box.x + last.box.width)) > last.box.height / 4);
    text += (apart ? ' ' : '') + (operation.font.decode(glyph.code) ?? ' ');
    last = glyph;
  }
  const all = text
    .split(/[\s,;:!?()[\]"„“”]+/)
    .map((word) => word.replace(/^[.\-–]+|[.\-–]+$/g, ''))
    .filter((word) => word !== '');
  const names = all
    .slice(1)
    .map((word, i) => [all[i]!, word])
    .filter((pair) => pair.every((word) => /^\p{Lu}/u.test(word)))
    .map((pair) => pair.join(' '));
  return [...all, ...names]
    .map((word) => word.toLowerCase())
    .filter((word) => word.length >= 5 || (word.length >= 4 && /\d/.test(word)));
}

/** Obstacles touching the area being redacted — the rest are none of this job's business. */
function blockingObstacles(obstacles: Obstacle[], rects: Rect[]): Obstacle[] {
  return obstacles.filter(
    (obstacle) => !obstacle.box || rects.some((rect) => overlaps(rect, obstacle.box!)),
  );
}

/**
 * What a redaction would remove — without changing the document.
 *
 * It exists so the user can be shown exactly what disappears **before** they
 * confirm, because deleted text does not come back out of the file.
 */
export function previewRedaction(
  page: PDFPage,
  rects: Rect[],
  standard?: StandardWidths,
  /** Annotations already taken out in the editor, by pdf.js id. */
  gone?: ReadonlySet<string>,
): { glyphs: number; obstacles: Obstacle[]; attached: number } {
  const beyond = outOfReach(page, rects, gone);
  if (beyond) return { glyphs: 0, obstacles: [{ reason: beyond }], attached: 0 };

  /* A page nothing can decode is an obstacle like any other: the person is
     told before they confirm, rather than after the save has failed. */
  const content = pageContentOrNothing(page, standard);
  if (!content) return { glyphs: 0, obstacles: [{ reason: t('this page cannot be read') }], attached: 0 };

  const centres: Point[] = [];

  for (const operation of content.operations) {
    for (const part of operation.parts) {
      if (part.kind !== 'glyphs') continue;
      for (const glyph of part.glyphs) {
        if (rects.some((rect) => covers(rect, glyph.box))) centres.push(centreOf(glyph.box));
      }
    }
  }

  return {
    glyphs: centres.length,
    obstacles: blockingObstacles(content.obstacles, rects),
    attached: attachedTo(page, rects, centres).length,
  };
}

/**
 * Removes the text from the marked areas and returns new document bytes.
 *
 * It works over the SOURCE pages, before the plan reorders or deletes any — the
 * areas were recorded against what the user saw.
 */
export async function applyRedactions(
  source: Uint8Array,
  redactions: Redaction[],
  standard?: StandardWidths,
): Promise<RedactionResult> {
  if (redactions.length === 0) {
    return { bytes: source, removed: 0, detached: 0, sameAddress: 0, elsewhere: [], attachments: false, refused: [] };
  }

  const doc = await PDFDocument.load(source, { ignoreEncryption: true });
  const pages = doc.getPages();

  const byPage = new Map<number, Redaction[]>();
  for (const redaction of redactions) {
    const list = byPage.get(redaction.page) ?? [];
    list.push(redaction);
    byPage.set(redaction.page, list);
  }

  const refused: { page: number; reason: string }[] = [];
  let removed = 0;
  let detached = 0;
  let changed = false;
  /** The pages text was taken out of for good, and not only written anew, with the fonts still written in. */
  const emptied = new Map<PDFPage, Set<string>>();
  /** What the structure tree may still say in words: content by page, and annotations. */
  const gone = { content: new Map<PDFRef, Set<number>>(), annotations: new Set<PDFRef>() };
  const addresses = new Set<string>();
  const words = new Set<string>();

  for (const [pageNumber, marked] of byPage) {
    const rects = marked.map((r) => r.rect);
    const cleared = clearing(marked);
    const page = pages[pageNumber - 1];
    if (!page) continue;

    const beyond = outOfReach(page, cleared);
    if (beyond) {
      refused.push({ page: pageNumber, reason: beyond });
      continue;
    }

    const content = pageContentOrNothing(page, standard);
    if (!content) {
      refused.push({ page: pageNumber, reason: t('this page cannot be read') });
      continue;
    }

    const blocking = blockingObstacles(content.obstacles, rects);
    if (blocking.length > 0) {
      // Nothing is touched: a partially redacted page looks like a finished job.
      refused.push({ page: pageNumber, reason: blocking.map((o) => o.reason).join('; ') });
      continue;
    }

    const edits: { start: number; end: number; text: string }[] = [];
    const marks = new Set<MarkedContent>();
    const centres: Point[] = [];
    const erased: { glyph: Glyph; operation: TextOperation }[] = [];
    const written = new Set<string>();

    for (const operation of content.operations) {
      const doomed = new Set<Glyph>();
      for (const part of operation.parts) {
        if (part.kind !== 'glyphs') continue;
        for (const glyph of part.glyphs) {
          if (!rects.some((rect) => covers(rect, glyph.box))) continue;
          doomed.add(glyph);
          if (!cleared.some((rect) => covers(rect, glyph.box))) continue;
          centres.push(centreOf(glyph.box));
          erased.push({ glyph, operation });
        }
      }
      const stays = operation.parts.some((part) => part.kind === 'glyphs' && part.glyphs.some((glyph) => !doomed.has(glyph)));
      if (stays) written.add(operation.font.name);
      if (doomed.size === 0) continue;

      removed += doomed.size;
      // As far as one already there: what it stands in was added with it.
      for (let at = operation.marks; at && !marks.has(at.mark); at = at.above) marks.add(at.mark);
      edits.push({ start: operation.start, end: operation.end, text: rewrite(operation, doomed) });
    }

    // Properties of a shape that is not rewritten, here or anywhere it is opened.
    if ([...marks, ...content.points].some((mark) => mark.malformed)) {
      refused.push({ page: pageNumber, reason: t('this page cannot be read') });
      continue;
    }

    const attached = attachedTo(page, cleared, centres);
    if (edits.length === 0 && attached.length === 0) continue;
    changed = true;

    if (attached.length > 0) {
      const { refs, addresses: led } = detach(doc, page, attached);
      detached += attached.length;
      for (const ref of refs) gone.annotations.add(ref);
      for (const address of led) addresses.add(address);
    }

    if (edits.length === 0) continue;
    if (erased.length > 0) {
      for (const [form, fonts] of content.lent) if (writesInTheGiven(form)) for (const font of fonts) written.add(font);
      emptied.set(page, written);
    }
    for (const word of wordsOf(erased)) words.add(word);
    /* A marked point has no content to be found by, so on a page that lost text
       none of them keeps words. */
    for (const point of content.points) marks.add(point);

    /* The sequence the text stood in keeps its number and nothing else. Not only
       the keys known to hold text are taken out: a name can be written in more
       ways than one, and what is not there cannot be spelled around. */
    const numbers = gone.content.get(page.ref) ?? new Set<number>();
    gone.content.set(page.ref, numbers);
    for (const mark of marks) {
      if (mark.mcid !== null) numbers.add(mark.mcid);
      if (mark.shared) dropReplacements(mark.shared);
      if (mark.inline) {
        edits.push({ ...mark.inline, text: mark.mcid === null ? '<<>>' : `<</MCID ${mark.mcid}>>` });
      }
    }

    replaceContents(doc, page, splice(content.bytes, edits));
    /* A picture of the page as it was, and what the program that made it kept
       there for itself. */
    page.node.delete(PDFName.of('Thumb'));
    page.node.delete(PDFName.of('PieceInfo'));
  }

  if (!changed) {
    return { bytes: source, removed, detached, sameAddress: 0, elsewhere: [], attachments: false, refused };
  }

  scrubStructure(doc, gone.content, gone.annotations);
  const sameAddress = linksLeadingTo(doc, addresses);
  const elsewhere = wordsElsewhere(doc, words);
  if (emptied.size > 0) {
    dropPictures(doc);
    forgetFonts(doc, emptied);
  }
  dropUnreachable(doc);

  return {
    bytes: await doc.save({ useObjectStreams: false }),
    removed,
    detached,
    sameAddress,
    elsewhere,
    attachments: emptied.size > 0 && hasAttachments(doc),
    refused,
  };
}

/** What is said about removed words the document still has somewhere else. */
export function elsewhereWarning(places: Elsewhere[]): string[] {
  if (places.length === 0) return [];
  const called: Record<Elsewhere, string> = {
    properties: t('the document’s title and properties'),
    bookmarks: t('the bookmarks'),
    comments: t('the comments'),
  };
  return [
    t('Some of the words removed from the page are also written elsewhere and stay there: {places}.', {
      places: places.map((place) => called[place]).join(', '),
    }),
  ];
}

/** What is said about an address that is still in the document somewhere else. */
export function sameAddressWarning(count: number): string[] {
  if (count === 0) return [];
  return [
    t('A link was removed with the text, but {n} other links in the document still lead to the same address.', {
      n: count,
    }),
  ];
}

/** The message about pages that could not be cleaned. */
export function refusalWarning(refused: RedactionResult['refused']): string[] {
  return refused.map(({ page, reason }) =>
    t('Page {n} was left untouched — the text there cannot be removed safely ({reason}).', {
      n: page,
      reason,
    }),
  );
}
