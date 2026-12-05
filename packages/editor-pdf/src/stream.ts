/**
 * Editing a page's content stream in place.
 *
 * The pieces here are shared by the two operations that change what a page
 * draws — deleting text ([`redact.ts`](./redact.ts)) and retyping it
 * ([`retype.ts`](./retype.ts)). Both work the same way: find the operator that
 * draws the text, write a new one over its byte range, and put the whole stream
 * back in place of the old object.
 *
 * They live apart from [`content.ts`](./content.ts) on purpose. That file only
 * reads; nothing in it can change a document. Keeping the writing side separate
 * means the reading side can be trusted at a glance.
 */

import { PDFArray, PDFName, PDFRef } from 'pdf-lib';
import type { PDFDocument, PDFPage } from 'pdf-lib';

import type { TextOperation } from './content.js';

/** A glyph string, written as hex so no byte needs escaping. */
export function hexOf(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return `<${out}>`;
}

/** Three decimals: a thousandth of a text unit is far below a printed dot. */
export function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/**
 * The `TJ` offset that moves the pen by a given advance.
 *
 * A number inside a `TJ` array shifts text by `-(n/1000) · Tfs · Th`, so `n` is
 * negative when the pen has to move forward. It is what holds the rest of a line
 * in place after something before it has changed length.
 */
export function adjustmentFor(advance: number, operation: TextOperation): number {
  const scale = operation.fontSize * operation.horizontalScale;
  if (scale === 0) return 0;
  return -(1000 * advance) / scale;
}

/**
 * Replaces byte ranges, in one pass: the stream copied once, whatever the number
 * of edits. Copied whole for each, ten thousand of them in a stream of half a
 * megabyte took minutes (the review of card 720). Two edits over the same bytes
 * are a mistake, and said as one rather than written.
 */
export function splice(
  bytes: Uint8Array,
  edits: { start: number; end: number; text: string }[],
): Uint8Array {
  const ordered = [...edits].sort((a, b) => a.start - b.start);
  const encoder = new TextEncoder();
  const parts: Uint8Array[] = [];
  let at = 0;
  let length = 0;
  for (const edit of ordered) {
    if (edit.start < at) throw new Error('Two changes to the same part of a page.');
    const replacement = encoder.encode(edit.text);
    parts.push(bytes.subarray(at, edit.start), replacement);
    length += edit.start - at + replacement.length;
    at = edit.end;
  }
  parts.push(bytes.subarray(at));
  length += bytes.length - at;

  const out = new Uint8Array(length);
  let written = 0;
  for (const part of parts) {
    out.set(part, written);
    written += part.length;
  }
  return out;
}

/**
 * Replaces a page's content stream with a single new one.
 *
 * **It writes over the existing object, not beside it.** A new stream with
 * `/Contents` redirected would leave the old one orphaned: nothing points at it
 * any more and no reader draws it — yet the bytes with the deleted text are still
 * in the file and come out with the first tool that unpacks streams. The check
 * caught exactly that.
 *
 * The array of streams is collapsed into the first one in the process — it was
 * read as one, so it is written back as one; the rest are emptied so nothing old
 * remains.
 *
 * **Unless another page draws it too.** A letterhead, or the `q` a stamping tool
 * puts round every page, is one stream for all of them, and written over it would
 * put this page's content on the others. Those are left, and this page stops
 * pointing at them.
 */
export function replaceContents(doc: PDFDocument, page: PDFPage, bytes: Uint8Array): void {
  const elsewhere = new Set<PDFRef>();
  for (const other of doc.getPages()) {
    if (other.ref !== page.ref) for (const ref of streamsOf(other)) elsewhere.add(ref);
  }
  const own = streamsOf(page).filter((ref) => !elsewhere.has(ref));

  const stream = doc.context.flateStream(bytes);
  const first = own[0];
  if (first) doc.context.assign(first, stream);
  for (const ref of own.slice(1)) {
    if (ref !== first) doc.context.assign(ref, doc.context.flateStream(new Uint8Array(0)));
  }
  page.node.set(PDFName.of('Contents'), first ?? doc.context.register(stream));
}

/** The streams a page is drawn from — also where the list of them is an object of its own. */
function streamsOf(page: PDFPage): PDFRef[] {
  const raw = page.node.get(PDFName.of('Contents'));
  const list = raw instanceof PDFRef ? page.doc.context.lookup(raw) : raw;
  if (list instanceof PDFArray) return list.asArray().filter((item): item is PDFRef => item instanceof PDFRef);
  return raw instanceof PDFRef ? [raw] : [];
}
