/**
 * The page plan and writing the modified document.
 *
 * Page operations change nothing until a save — until then there is only a
 * *plan*: which source page goes where, and with what rotation. That is what
 * makes undo trivial, and what lets annotations stay with their source page no
 * matter how many times the pages are shuffled.
 */

import { PDFDocument, degrees } from 'pdf-lib';
import { t } from '@uleditor/i18n';

import { dropImported, missingGlyphWarning, writeAnnotations, type Annotation } from './annotations.js';
import { dropUnreachable } from './attached.js';
import { arrangePages, forgetPages, hasAttachments, keepOnlyPages, pinDestinations } from './pages.js';
import {
  applyRedactions,
  elsewhereWarning,
  refusalWarning,
  sameAddressWarning,
  type Redaction,
} from './redact.js';
import { standardWidths, type FontLoader } from './text.js';

export interface PagePlan {
  /** The page number in the SOURCE document, 1-based. */
  source: number;
  /** Rotation on top of what the page already has: 0, 90, 180 or 270. */
  rotate: number;
}

export function identityPlan(pageCount: number): PagePlan[] {
  return Array.from({ length: pageCount }, (_, i) => ({ source: i + 1, rotate: 0 }));
}

/** Whether the plan is untouched — same order, every page, no rotations. */
export function isIdentity(plan: PagePlan[], pageCount: number): boolean {
  if (plan.length !== pageCount) return false;
  return plan.every((entry, index) => entry.source === index + 1 && entry.rotate === 0);
}

export function rotatePage(plan: PagePlan[], index: number, delta: number): PagePlan[] {
  return plan.map((entry, i) =>
    i === index ? { ...entry, rotate: (((entry.rotate + delta) % 360) + 360) % 360 } : entry,
  );
}

export function removePage(plan: PagePlan[], index: number): PagePlan[] {
  // A document with no pages at all is not a valid PDF.
  if (plan.length <= 1) return plan;
  return plan.filter((_, i) => i !== index);
}

export function movePage(plan: PagePlan[], index: number, delta: number): PagePlan[] {
  const target = index + delta;
  if (target < 0 || target >= plan.length) return plan;
  const next = [...plan];
  const [entry] = next.splice(index, 1);
  if (entry) next.splice(target, 0, entry);
  return next;
}

/** Source page (1-based) → position in the output (0-based). */
export function pageMapOf(plan: PagePlan[]): Map<number, number> {
  const map = new Map<number, number>();
  plan.forEach((entry, index) => {
    // If the same page appears more than once, annotations go to the first occurrence.
    if (!map.has(entry.source)) map.set(entry.source, index);
  });
  return map;
}

/** How many pages were deleted, rotated and moved — for describing the changes. */
export function describePlan(plan: PagePlan[], pageCount: number): string[] {
  const changes: string[] = [];

  const removed = pageCount - plan.length;
  if (removed > 0) changes.push(t('{n} pages deleted', { n: removed }));

  const rotated = plan.filter((e) => e.rotate !== 0).length;
  if (rotated > 0) changes.push(t('{n} rotated', { n: rotated }));

  const reordered = plan.some((entry, index) => entry.source !== index + 1);
  if (reordered && removed === 0) changes.push(t('order changed'));

  return changes;
}

export interface SaveDocumentResult {
  bytes: Uint8Array;
  /** Features of the source document this write could not preserve. */
  lost: string[];
  /** Whether text marked for deletion is still in it. `lost` says on which pages. */
  refused: boolean;
}

/**
 * Puts the pages of the document as the plan has them — rotated, in order, and the
 * deleted ones out of the file.
 *
 * Everything is done on the source document, so what is none of our business —
 * bookmarks, forms, metadata, attachments — stays. `alone` is for pages taken out
 * into a file of their own, where it does not.
 */
async function carryOut(
  source: Uint8Array,
  plan: PagePlan[],
  pageCount: number,
  alone: boolean,
): Promise<{ bytes: Uint8Array; lost: string[] }> {
  const doc = await PDFDocument.load(source, { ignoreEncryption: true });
  const pages = doc.getPages();
  // Counted differently than on screen, a number would mean another page.
  if (pages.length !== pageCount) throw new Error(t('The pages of this document cannot be told apart.'));

  const kept = plan.map((entry) => pages[entry.source - 1]!);
  plan.forEach((entry, i) => {
    if (entry.rotate === 0) return;
    const page = kept[i]!;
    page.setRotation(degrees((page.getRotation().angle + entry.rotate) % 360));
  });

  const lost: string[] = [];
  const whole = new Set(plan.map((entry) => entry.source)).size === pageCount;
  const inOrder = plan.every((entry, i) => i === 0 || entry.source > plan[i - 1]!.source);

  if (!whole || !inOrder || alone) arrangePages(doc, kept);
  if (alone) keepOnlyPages(doc, kept);

  if (!whole || alone) {
    if (!forgetPages(doc, kept, pages)) {
      lost.push(t('Something from the deleted pages may still be in the file: a part of it cannot be read.'));
    }
    if (hasAttachments(doc)) lost.push(attachmentsStay());
  } else if (!inOrder) {
    pinDestinations(doc, kept, pages);
    dropUnreachable(doc);
  }

  return { bytes: await doc.save({ useObjectStreams: false }), lost };
}

/** Said where something was taken out: often enough it is the document this was made from. */
const attachmentsStay = () => t('The files attached to this document stay in it as they were.');

/** Writes the document according to the plan, with its annotations. */
export async function saveDocument(
  source: Uint8Array,
  plan: PagePlan[],
  annotations: Annotation[],
  pageCount: number,
  /** The font bytes for the text boxes. */
  loadFont?: FontLoader,
  /** The areas whose text is removed from the document itself. */
  redactions: Redaction[] = [],
  /** Annotations the file was opened with that were since edited or deleted, by pdf.js id. */
  dropped: readonly string[] = [],
  /** For pages taken out into a file of their own: the number each has on screen. */
  alone?: readonly number[],
): Promise<SaveDocumentResult> {
  const lost: string[] = [];

  /*
   * The annotations that were edited or deleted go first, while the objects still
   * have the numbers pdf.js read them by. And before the redaction, which refuses
   * an area a text box lies over: one the person has deleted no longer does.
   */
  source = await dropImported(source, dropped);

  const untouched = isIdentity(plan, pageCount) && !alone;
  if (!untouched) {
    const carried = await carryOut(source, plan, pageCount, !!alone);
    source = carried.bytes;
    lost.push(...carried.lost);
  }

  /*
   * Then the redaction, on the pages that are left. The areas were marked on the
   * source pages, so each goes along to where its page is now; the area itself is
   * in the page's own space, which neither an order nor a rotation changes. One on
   * a deleted page has nothing left to do — and nothing to be refused for.
   */
  const positions = pageMapOf(plan);
  const cleaned = await applyRedactions(
    source,
    redactions.flatMap((redaction) => {
      const position = positions.get(redaction.page);
      return position === undefined ? [] : [{ ...redaction, page: position + 1 }];
    }),
    // The metrics of the standard fonts come from the same font we write with.
    loadFont && redactions.length > 0 ? await standardWidths(loadFont) : undefined,
  );
  lost.push(
    ...refusalWarning(cleaned.refused.map((r) => ({ ...r, page: alone?.[r.page - 1] ?? r.page }))),
    ...sameAddressWarning(cleaned.sameAddress),
    ...elsewhereWarning(cleaned.elsewhere),
  );
  if (cleaned.attachments && !lost.includes(attachmentsStay())) lost.push(attachmentsStay());

  const { bytes, missingGlyphs } = await writeAnnotations(
    cleaned.bytes,
    annotations,
    untouched ? undefined : positions,
    loadFont,
  );
  return {
    bytes,
    lost: [...lost, ...missingGlyphWarning(missingGlyphs)],
    refused: cleaned.refused.length > 0,
  };
}

/* ── merging and extracting ──────────────────────────────────────────── */

/**
 * Merges the pages of another PDF into the existing plan.
 *
 * It returns **new source bytes** alongside the extended plan: unlike rotation
 * and deletion, a merge cannot be described by a plan over the old source,
 * because the pages being added do not exist in it. That makes this the one page
 * operation that changes the source in memory immediately.
 */
export async function mergeInto(
  source: Uint8Array,
  plan: PagePlan[],
  incoming: Uint8Array,
  at: number,
): Promise<{ bytes: Uint8Array; plan: PagePlan[]; added: number; lost: string[] }> {
  const base = await PDFDocument.load(source, { ignoreEncryption: true });
  const extra = await PDFDocument.load(incoming, { ignoreEncryption: true });

  const before = base.getPageCount();
  const pages = await base.copyPages(extra, extra.getPageIndices());
  for (const page of pages) base.addPage(page);

  const added = pages.length;
  if (added === 0) throw new Error(t('The chosen PDF has no pages.'));

  // The new pages sit at the end of the source, but in the plan they go where asked.
  const inserted: PagePlan[] = Array.from({ length: added }, (_, i) => ({
    source: before + i + 1,
    rotate: 0,
  }));

  const index = Math.max(0, Math.min(at, plan.length));
  const next = [...plan.slice(0, index), ...inserted, ...plan.slice(index)];

  return {
    bytes: await base.save({ useObjectStreams: false }),
    plan: next,
    added,
    lost: [t('Merging does not carry over bookmarks, forms or attachments from the inserted document.')],
  };
}

/**
 * Extracts a subset of pages into a new document. The source stays untouched —
 * hence "extract" rather than "split": nobody wants their document halved on
 * disk because they wanted three pages out of it.
 *
 * They go out as they are on screen, and not as they were in the file: text that
 * was deleted from them is not in the new one either. Where it cannot be removed
 * no file is made. This one is made to be sent.
 */
export async function extractPages(
  source: Uint8Array,
  plan: PagePlan[],
  positions: number[],
  annotations: Annotation[],
  pageCount: number,
  loadFont?: FontLoader,
  redactions: Redaction[] = [],
  dropped: readonly string[] = [],
): Promise<SaveDocumentResult> {
  const wanted = [...new Set(positions)].filter((position) => plan[position - 1]).sort((a, b) => a - b);
  const entries = wanted.map((position) => plan[position - 1]!);
  if (entries.length === 0) throw new Error(t('No page selected.'));

  const result = await saveDocument(
    source,
    entries,
    annotations,
    pageCount,
    loadFont,
    redactions,
    dropped,
    wanted,
  );
  if (result.refused) throw new Error(result.lost.join(' '));
  return result;
}

/** `1-3, 7, 10-12` → `[1,2,3,7,10,11,12]`, clamped to the pages that exist. */
export function parseRanges(input: string, max: number): number[] {
  const out = new Set<number>();

  for (const part of input.split(',')) {
    const piece = part.trim();
    if (!piece) continue;

    const range = /^(\d+)\s*[-–]\s*(\d+)$/.exec(piece);
    if (range) {
      const from = Number(range[1]);
      const to = Number(range[2]);
      for (let i = Math.min(from, to); i <= Math.max(from, to); i++) {
        if (i >= 1 && i <= max) out.add(i);
      }
      continue;
    }

    const single = Number(piece);
    if (Number.isInteger(single) && single >= 1 && single <= max) out.add(single);
  }

  return [...out].sort((a, b) => a - b);
}
