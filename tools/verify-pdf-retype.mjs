/**
 * Retyping a line **in the document's own font**.
 *
 * The old route deleted the line and wrote a new one with our embedded font. It
 * was right in the file and wrong on the page: everything except Helvetica came
 * back in different letterforms, so a corrected invoice announced itself as
 * corrected. This is what replaced it, and these are the properties that have to
 * hold for it to be worth anything:
 *
 * - the words change and **nothing else does** — same font object, no new font
 *   in the file, the same size and place;
 * - **the pen ends where it did**, so whatever follows on the line stays put
 *   even when the new text is shorter or longer;
 * - a character the font cannot write is **refused by name**, not written as a
 *   blank, so the caller can fall back to our font and say why;
 * - a line that has moved since it was picked is **not** rewritten over
 *   whatever now sits in its place.
 *
 * No browser: this is the content stream in and the content stream out. What the
 * editor does around it is checked in `verify-pdf-editing.mjs`.
 *
 *   node tools/verify-pdf-retype.mjs
 */

import { PDFDocument, PDFName, PDFString, decodePDFRawStream } from 'pdf-lib';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import './ts-resolve.mjs';
import {
  makeGapSpacedPdf,
  makeLigaturePdf,
  makePdf,
  makeSplitLinePdf,
  makeToUnicodePdf,
} from './fixtures.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(resolve(ROOT, 'packages/editor-pdf/package.json'));
const load = (file) =>
  import(pathToFileURL(resolve(ROOT, `packages/editor-pdf/src/${file}`)).href);

const { applyRetype, gatherLine } = await load('retype.ts');
const { findEditableLine } = await load('edit.ts');
const { readPageContent, boundsOfOperation, textOf } = await load('content.ts');
const { standardWidths } = await load('text.ts');

const FONTS = {
  sans: 'LiberationSans-Regular.ttf',
  'sans-bold': 'LiberationSans-Bold.ttf',
  'sans-italic': 'LiberationSans-Italic.ttf',
};
const loadFont = async (face) =>
  new Uint8Array(await readFile(require.resolve(`pdfjs-dist/standard_fonts/${FONTS[face]}`)));

const checks = [];
function check(name, passed, detail = '') {
  checks.push({ name, passed, detail });
  console.log(`[${passed ? '  ok  ' : ' FAIL '}] ${name}${detail ? `  — ${detail}` : ''}`);
}

const standard = await standardWidths(loadFont);
const bytesOf = (pdf) => new Uint8Array(Buffer.from(pdf, 'latin1'));

/** Every text operator of the first page, read back from finished bytes. */
async function operationsOf(bytes) {
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true });
  const page = doc.getPages()[0];
  return readPageContent(page, standard).operations.map((operation) => ({
    text: textOf(operation),
    bounds: boundsOfOperation(operation),
    font: operation.font,
    size: operation.effectiveSize,
    origin: operation.origin,
  }));
}

/* ── a line rewritten keeps everything but its words ─────────────────── */

{
  const source = bytesOf(makeToUnicodePdf('Name and surname'));
  const [before] = await operationsOf(source);

  const outcome = await applyRetype(
    source,
    { page: 1, rect: before.bounds, before: 'Name and surname', after: 'Name and address' },
    standard,
  );
  check('a line in a mapped font is rewritten', outcome.kind === 'done', outcome.kind);

  if (outcome.kind === 'done') {
    const [after] = await operationsOf(outcome.bytes);
    check('the words are the new ones', after.text === 'Name and address', String(after.text));
    check(
      'the font is the one that was already there',
      after.font.baseFont === before.font.baseFont && after.font.name === before.font.name,
      `${before.font.baseFont} → ${after.font.baseFont}`,
    );
    check('the size is untouched', after.size === before.size, `${before.size} → ${after.size}`);
    check(
      'and so is the baseline',
      Math.abs(after.origin.x - before.origin.x) < 0.001 &&
        Math.abs(after.origin.y - before.origin.y) < 0.001,
      `${JSON.stringify(before.origin)} → ${JSON.stringify(after.origin)}`,
    );

    /* The whole point: nothing is embedded to write the replacement, because the
       replacement is written with what the document already carried. */
    const doc = await PDFDocument.load(outcome.bytes, { ignoreEncryption: true });
    const fonts = doc.getPages()[0].node.Resources()?.lookup(PDFName.of('Font'));
    const names = [...fonts.entries()].map(([key]) => key.asString());
    check(
      'no font was added to the page',
      names.length === 1 && names[0] === '/F1',
      names.join(' '),
    );
  }
}

/* ── what the line said beside its glyphs ───────────────────────────── */

{
  /* The words a reader copies and searches can be written beside the glyphs, in the
     sequence that holds them and in the structure tree above it. Retyped, the line
     kept saying the old words there (card 720). */
  const doc = await PDFDocument.load(bytesOf(makeToUnicodePdf('Name and surname')));
  const page = doc.getPages()[0];
  const { context } = doc;
  const drawn = '/Q /MC0 BDC /P <</ActualText (Name and surname outer)>> BDC /Span <</MCID 0 /ActualText (Name and surname)>> BDC BT /F1 12 Tf 30 110 Td (Name and surname) Tj ET EMC EMC EMC';
  page.node.set(PDFName.of('Contents'), context.register(context.stream(drawn)));
  // And once in the page's resources, where the sequence names its properties.
  page.node.Resources().set(PDFName.of('Properties'), context.obj({ MC0: { ActualText: PDFString.of('Name and surname shared') } }));
  const root = context.nextRef();
  const element = context.register(context.obj({ S: 'Span', P: root, Pg: page.ref, K: 0, ActualText: PDFString.of('Name and surname'), Alt: PDFString.of('surname') }));
  const above = context.register(context.obj({ S: 'P', P: root, K: [element], ActualText: PDFString.of('Name and surname above') }));
  context.assign(root, context.obj({ Type: 'StructTreeRoot', K: [above] }));
  doc.catalog.set(PDFName.of('StructTreeRoot'), root);
  const source = await doc.save({ useObjectStreams: false });

  const [before] = await operationsOf(source);
  const outcome = await applyRetype(source, { page: 1, rect: before.bounds, before: 'Name and surname', after: 'Name and address' }, standard);
  check('a line with words beside its glyphs is rewritten', outcome.kind === 'done', outcome.kind);
  if (outcome.kind === 'done') {
    const written = await PDFDocument.load(outcome.bytes, { ignoreEncryption: true });
    const contents = written.getPages()[0].node.lookup(PDFName.of('Contents'));
    const stream = new TextDecoder('latin1').decode(decodePDFRawStream(contents).decode());
    const tree = [...written.context.enumerateIndirectObjects()]
      .map(([, object]) => object.toString())
      .filter((text) => /\/S \/(?:Span|P)\b/.test(text))
      .join(' ');
    check(
      'and none of them say the old words any more, in the page or in its structure',
      !/surname/.test(stream.replace('(Name and address)', '')) && !/surname/.test(tree) && /MCID 0/.test(stream) &&
        !/surname/.test(written.getPages()[0].node.Resources().lookup(PDFName.of('Properties')).toString()),
      `${stream.slice(0, 120)} | ${tree.slice(0, 160)}`,
    );
    const [after] = await operationsOf(outcome.bytes);
    check('while the line reads as it was typed', after.text === 'Name and address', String(after.text));
  }
}

/* ── what the review of card 720 made of it ────────────────────────────── */

{
  /** The fixture's line drawn by this stream, with whatever `more` does to the file. */
  const tagged = async (drawn, more = () => {}) => {
    const doc = await PDFDocument.load(bytesOf(makeToUnicodePdf('Name and surname')));
    const page = doc.getPages()[0];
    page.node.set(PDFName.of('Contents'), doc.context.register(doc.context.stream(drawn)));
    more(doc, page);
    return doc.save({ useObjectStreams: false });
  };
  const LINE = 'BT /F1 12 Tf 30 110 Td (Name and surname) Tj ET';
  const retype = async (source) => {
    const [before] = await operationsOf(source);
    const began = Date.now();
    const outcome = await applyRetype(source, { page: 1, rect: before.bounds, before: 'Name and surname', after: 'Name and address' }, standard).catch((e) => ({ kind: 'threw', reason: e.message }));
    return { ...outcome, took: Date.now() - began };
  };

  // A dictionary inside an array before the one the sequence has: rewritten, it took the array's end.
  const array = await retype(await tagged(`/Span [<</X 1>>] <</MCID 0 /ActualText (Name and surname)>> BDC ${LINE} EMC 0 0 m 100 100 l S`));
  check('properties of a shape that is not rewritten are refused, not broken', array.kind === 'refused', `${array.kind} ${array.reason ?? ''}`);

  const huge = await retype(await tagged(`/Span <</MCID 12345678901234567890123 /ActualText (Name and surname)>> BDC ${LINE} EMC`));
  check('and so is an MCID no number can be written back as', huge.kind === 'refused', `${huge.kind} ${huge.reason ?? ''}`);

  // A link over the words led where the old ones did.
  const linked = await retype(
    await tagged(LINE, (doc, page) => {
      const link = doc.context.register(doc.context.obj({ Type: 'Annot', Subtype: 'Link', Rect: [30, 105, 100, 125], A: { S: 'URI', URI: PDFString.of('mailto:old@example.org') } }));
      page.node.set(PDFName.of('Annots'), doc.context.obj([link]));
    }),
  );
  check('a line with a link over it is left to the route that takes the link away', linked.kind === 'refused', `${linked.kind} ${linked.reason ?? ''}`);

  // Thousands of sequences, one inside another: each edit copied the whole stream.
  const depth = 40_000;
  const deep = await retype(await tagged(`${'/Span <</MCID 0>> BDC '.repeat(depth)}${LINE}${' EMC'.repeat(depth)}`));
  check('a line inside forty thousand sequences is rewritten at once', deep.kind === 'done' && deep.took < 3000, `${deep.kind} in ${deep.took} ms`);

  // One list of children shared by thousands of elements, each of which went through all of it.
  const tangled = await retype(
    await tagged(`/Span <</MCID 0>> BDC ${LINE} EMC`, (doc, page) => {
      const { context } = doc;
      const shared = context.nextRef();
      const root = context.nextRef();
      const elements = Array.from({ length: 3000 }, () => context.register(context.obj({ S: 'P', K: shared })));
      context.assign(shared, context.obj([...elements, context.obj({ S: 'Span', Pg: page.ref, K: 0, ActualText: PDFString.of('Name and surname') })]));
      context.assign(root, context.obj({ Type: 'StructTreeRoot', K: [elements[0]] }));
      doc.catalog.set(PDFName.of('StructTreeRoot'), root);
    }),
  );
  check('a structure that lists itself thousands of times is refused, and soon', tangled.kind !== 'done' && tangled.took < 5000, `${tangled.kind} in ${tangled.took} ms: ${tangled.reason ?? ''}`);
}

/* ── the pen ends where it did ───────────────────────────────────────── */

{
  /*
   * Two operators that read as one line, the second placed by nothing but where
   * the first left the pen. They are edited as one — and what the arithmetic has
   * to get right is how far the rest of the line moves when the middle of it
   * changes length.
   */
  const source = bytesOf(makeToUnicodePdf('Name and surname', { trailer: ' [ok]' }));
  const before = await operationsOf(source);
  check('the fixture has a line and a trailer', before.length === 2, `${before.length} operators`);

  /* Every glyph in this fixture is 500 wide at 12 pt. The expected movement is
     therefore counted out of the text, not out of the code being checked. */
  const STEP = 6;
  const ORIGINAL = 'Name and surname [ok]';
  const rightOf = (operation) => operation.bounds.x + operation.bounds.width;

  for (const [label, text] of [
    ['a line that lost a word', 'Name [ok]'],
    ['a line that gained one', 'Name and surname more [ok]'],
    /* Only letters this page already draws — the point here is the arithmetic. */
    ['a line whose length did not change', 'Name and surnome [ok]'],
  ]) {
    const outcome = await applyRetype(
      source,
      { page: 1, rect: before[0].bounds, before: ORIGINAL, after: text },
      standard,
    );
    if (outcome.kind !== 'done') {
      check(`${label} is rewritten`, false, outcome.kind);
      continue;
    }
    const after = await operationsOf(outcome.bytes);
    check(
      `${label} reads as it should`,
      after.map((operation) => operation.text).join('') === text,
      JSON.stringify(after.map((operation) => operation.text).join('')),
    );
    const moved = rightOf(after.at(-1)) - rightOf(before.at(-1));
    const expected = (text.length - ORIGINAL.length) * STEP;
    check(
      `${label} ends exactly ${expected} pt from where it ended`,
      Math.abs(moved - expected) < 0.05,
      `moved ${moved.toFixed(2)} pt`,
    );
  }
}

/* ── a line the file keeps in pieces ─────────────────────────────────── */

{
  /*
   * The invoice case, and the one this was reported on. `E93.89` is the sign in
   * one instruction and the figure in another; the row's label sits far away in
   * its own column on the same baseline. Clicking the figure has to offer the
   * whole amount and not the label.
   */
  const source = bytesOf(makeSplitLinePdf());
  const doc = await PDFDocument.load(source, { ignoreEncryption: true });
  const page = doc.getPages()[0];

  const found = findEditableLine(page, { x: 210, y: 114 }, standard);
  check('the figure is offered for editing', !!found && 'line' in found, JSON.stringify(found));
  check(
    'and what is offered is the whole amount',
    found?.line?.text === 'E93.89',
    JSON.stringify(found?.line?.text),
  );
  check(
    'the label in the other column is not part of it',
    !(found?.line?.text ?? '').includes('Total'),
    JSON.stringify(found?.line?.text),
  );
  check(
    'the anchor is the one instruction that was clicked',
    Math.abs((found?.line?.anchor?.x ?? 0) - 206) < 0.01,
    `x ${found?.line?.anchor?.x}`,
  );

  const outcome = await applyRetype(
    source,
    { page: 1, rect: found.line.anchor, before: 'E93.89', after: 'E93.99' },
    standard,
  );
  check('the amount is corrected in place', outcome.kind === 'done', outcome.kind);

  if (outcome.kind === 'done') {
    const after = await operationsOf(outcome.bytes);
    check(
      'the whole page still reads as it should',
      after.map((operation) => operation.text).join('|') === 'Total|E|93.99',
      after.map((operation) => operation.text).join('|'),
    );
    const before = await operationsOf(source);
    check(
      'the sign did not move',
      Math.abs(after[1].bounds.x - before[1].bounds.x) < 0.01,
      `x ${before[1].bounds.x} → ${after[1].bounds.x}`,
    );
    check(
      'the label did not move',
      Math.abs(after[0].bounds.x - before[0].bounds.x) < 0.01,
      `x ${before[0].bounds.x} → ${after[0].bounds.x}`,
    );
    check(
      'and the figure kept its width',
      Math.abs(after[2].bounds.width - before[2].bounds.width) < 0.01,
      `${before[2].bounds.width} → ${after[2].bounds.width}`,
    );
  }
}

/* ── the line reflows, and only the line ─────────────────────────────── */

{
  /*
   * The change is in the first piece of the line, so the piece after it has to
   * move along by exactly what was gained — and the column beside it must not
   * move by anything at all. Getting this wrong is what put two words on top of
   * one another in a screenshot of a corrected invoice.
   */
  const source = bytesOf(makeSplitLinePdf());
  const doc = await PDFDocument.load(source, { ignoreEncryption: true });
  const found = findEditableLine(doc.getPages()[0], { x: 210, y: 114 }, standard);
  const before = await operationsOf(source);

  const STEP = 6; // every glyph in this fixture is 500 wide at 12 pt

  const outcome = await applyRetype(
    source,
    /* Only letters this page already draws — the arithmetic is the point. */
    { page: 1, rect: found.line.anchor, before: 'E93.89', after: 'Eto93.89' },
    standard,
  );
  check('a longer piece is written', outcome.kind === 'done', outcome.kind);

  if (outcome.kind === 'done') {
    const after = await operationsOf(outcome.bytes);
    check(
      'the line reads as it should',
      after.slice(1).map((operation) => operation.text).join('') === 'Eto93.89',
      after.map((operation) => operation.text).join('|'),
    );
    /* Which instruction ends up holding the new letters is the file's business;
       where the line ends is the page's. It has to have grown by exactly what
       was added and not by a hair more. */
    const right = (list) => Math.max(...list.slice(1).map((o) => o.bounds.x + o.bounds.width));
    check(
      'the line grew by exactly what was gained',
      Math.abs(right(after) - right(before) - 2 * STEP) < 0.01,
      `right edge ${right(before)} → ${right(after)}, expected +${2 * STEP}`,
    );
    check(
      'and the column beside it did not move at all',
      after[0].bounds.x === before[0].bounds.x && after[0].text === before[0].text,
      `x ${before[0].bounds.x} → ${after[0].bounds.x}`,
    );
    check(
      'nothing is drawn over anything',
      after[1].bounds.x + after[1].bounds.width <= after[2].bounds.x + 0.01,
      `${(after[1].bounds.x + after[1].bounds.width).toFixed(2)} then ${after[2].bounds.x}`,
    );
    check(
      'and the pieces are still in reading order',
      after[1].bounds.x < after[2].bounds.x,
      `${after[1].bounds.x} then ${after[2].bounds.x}`,
    );
  }

  const shorter = await applyRetype(
    source,
    { page: 1, rect: found.line.anchor, before: 'E93.89', after: '93.89' },
    standard,
  );
  check('a piece can go entirely', shorter.kind === 'done', shorter.kind);
  if (shorter.kind === 'done') {
    const after = await operationsOf(shorter.bytes);
    check(
      'the line closes up by exactly what went',
      Math.abs(after.at(-1).bounds.x - before.at(-1).bounds.x + STEP) < 0.01,
      `x ${before.at(-1).bounds.x} → ${after.at(-1).bounds.x}, expected -${STEP}`,
    );
    check(
      'and the column still did not move',
      after[0].bounds.x === before[0].bounds.x,
      `x ${before[0].bounds.x} → ${after[0].bounds.x}`,
    );
  }
}

/* ── a document that writes its spaces as gaps ───────────────────────── */

{
  /*
   * TeX, and plenty else, puts a number between two words instead of drawing a
   * space. Read without allowing for that, the line says `Totalduenow`; written
   * without allowing for it, a space typed into it has nowhere to come from.
   */
  const source = bytesOf(makeGapSpacedPdf());
  const doc = await PDFDocument.load(source, { ignoreEncryption: true });
  const found = findEditableLine(doc.getPages()[0], { x: 40, y: 114 }, standard);
  check(
    'a gap between two words is read as a space',
    found?.line?.text === 'Total due now',
    JSON.stringify(found?.line?.text),
  );

  const outcome = await applyRetype(
    source,
    { page: 1, rect: found.line.anchor, before: 'Total due now', after: 'Total due to date now' },
    standard,
  );
  check('and a space can be typed into it', outcome.kind === 'done', outcome.kind);

  if (outcome.kind === 'done') {
    const [after] = await operationsOf(outcome.bytes);
    /* Read as a line rather than as an operator: the spaces are gaps, and only
       the line reading knows that. */
    const written2 = await PDFDocument.load(outcome.bytes, { ignoreEncryption: true });
    const content2 = readPageContent(written2.getPages()[0], standard);
    const line2 = gatherLine(content2, content2.operations[0]);
    check(
      'the line reads with its new words',
      line2.text === 'Total due to date now',
      JSON.stringify(line2.text),
    );
    /* Written as gaps, like the ones already there — the font has no space to
       draw, and inventing one would come out as a blank rectangle. */
    const written = new TextDecoder('latin1').decode(outcome.bytes);
    check(
      'and the new spaces are gaps too, not letters',
      !/\(Total due/.test(written),
      'no space glyph was invented',
    );
    const before = await operationsOf(source);
    check(
      'the line grew by exactly what was added',
      Math.abs(
        after.bounds.x +
          after.bounds.width -
          (before[0].bounds.x + before[0].bounds.width) -
          (2 * 6 + 4 * 6 + 2 * 3),
      ) < 0.01,
      `right edge ${(before[0].bounds.x + before[0].bounds.width).toFixed(2)} → ${(after.bounds.x + after.bounds.width).toFixed(2)}`,
    );
  }
}

/* ── the standard fourteen, where the widths are agreed rather than listed ── */

{
  const source = bytesOf(makePdf('Total 100 EUR'));
  const [before] = await operationsOf(source);
  const outcome = await applyRetype(
    source,
    { page: 1, rect: before.bounds, before: 'Total 100 EUR', after: 'Total 250 EUR' },
    standard,
  );
  check('a font that is only named can be written too', outcome.kind === 'done', outcome.kind);
  if (outcome.kind === 'done') {
    const [after] = await operationsOf(outcome.bytes);
    check('with the new figure', after.text === 'Total 250 EUR', String(after.text));
  }
}

/* ── what the font cannot write is named, not blanked ────────────────── */

{
  const source = bytesOf(makeToUnicodePdf('Name and surname'));
  const [before] = await operationsOf(source);
  const outcome = await applyRetype(
    source,
    { page: 1, rect: before.bounds, before: 'Name and surname', after: 'Name and surname čć' },
    standard,
  );
  check('a letter the document never had is refused', outcome.kind === 'missing', outcome.kind);
  check(
    'and it is named, both of them',
    outcome.kind === 'missing' && outcome.chars.join('') === 'čć',
    outcome.kind === 'missing' ? outcome.chars.join(' ') : '',
  );
}

/* ── an embedded font with no map at all, which is the ordinary case ─── */

{
  /*
   * A subset of a font and no `/ToUnicode`: this is what a real invoice looks
   * like, and going by the map alone not one letter of it could be written. What
   * the page already draws can be, though — those codes have glyphs behind them
   * by definition.
   */
  const source = bytesOf(makeToUnicodePdf('Name and surname', { embedded: true, noMap: true }));
  const [before] = await operationsOf(source);

  const outcome = await applyRetype(
    source,
    { page: 1, rect: before.bounds, before: 'Name and surname', after: 'Name and address' },
    standard,
  );
  check(
    'a page with no map is edited from the letters it already draws',
    outcome.kind === 'done',
    outcome.kind,
  );
  if (outcome.kind === 'done') {
    const [after] = await operationsOf(outcome.bytes);
    check('and it reads as it should', after.text === 'Name and address', String(after.text));
  }

  const beyond = await applyRetype(
    source,
    { page: 1, rect: before.bounds, before: 'Name and surname', after: 'Name and prize' },
    standard,
  );
  check(
    'a letter that page never drew is still refused',
    beyond.kind === 'missing' && beyond.chars.join('') === 'piz',
    beyond.kind === 'missing' ? beyond.chars.join(' ') : beyond.kind,
  );
}

/* ── refusals that protect the document ──────────────────────────────── */

{
  const source = bytesOf(makeToUnicodePdf('Name and surname'));
  const [before] = await operationsOf(source);

  const broken = await applyRetype(
    source,
    { page: 1, rect: before.bounds, before: 'Name and surname', after: 'Name\nand surname' },
    standard,
  );
  check('a line break sends the edit down the other route', broken.kind === 'refused', broken.kind);

  const moved = await applyRetype(
    source,
    { page: 1, rect: before.bounds, before: 'Something else entirely', after: 'Anything' },
    standard,
  );
  check('a line that no longer reads the same is left alone', moved.kind === 'refused', moved.kind);

  const elsewhere = await applyRetype(
    source,
    {
      page: 1,
      rect: { ...before.bounds, y: before.bounds.y + 40 },
      before: 'Name and surname',
      after: 'Anything',
    },
    standard,
  );
  check('and so is one that has moved', elsewhere.kind === 'refused', elsewhere.kind);

  const gone = await applyRetype(
    source,
    { page: 9, rect: before.bounds, before: 'Name and surname', after: 'Anything' },
    standard,
  );
  check('a page that is not there is not written to', gone.kind === 'refused', gone.kind);
}

/* ── twice over, because an edit is rarely the last one ──────────────── */

{
  const source = bytesOf(makeToUnicodePdf('Name and surname'));
  const [first] = await operationsOf(source);
  const once = await applyRetype(
    source,
    { page: 1, rect: first.bounds, before: 'Name and surname', after: 'Name and address' },
    standard,
  );
  if (once.kind !== 'done') {
    check('the first edit went through', false, once.kind);
  } else {
    const [second] = await operationsOf(once.bytes);
    const twice = await applyRetype(
      once.bytes,
      { page: 1, rect: second.bounds, before: 'Name and address', after: 'Name and username' },
      standard,
    );
    check('a second edit lands on the first', twice.kind === 'done', twice.kind);
    if (twice.kind === 'done') {
      const [after] = await operationsOf(twice.bytes);
      check('and reads as it should', after.text === 'Name and username', String(after.text));
    }
  }
}

/* ── a glyph that draws two letters ──────────────────────────────────── */

/*
 * A ligature is one code standing for `fi`, and there is no way to take the `f`
 * out of it and keep the `i`. An edit that reaches into one therefore has to
 * carry the whole glyph and write back everything it stood for — or the page
 * quietly loses a letter the user never touched, with the arithmetic still
 * perfect and nothing to show that anything went wrong.
 */
{
  const source = bytesOf(makeLigaturePdf());
  const [before] = await operationsOf(source);
  check('the ligature reads as the letters it draws', before.text === 'file', String(before.text));

  const outcome = await applyRetype(
    source,
    { page: 1, rect: before.bounds, before: 'file', after: 'Zile' },
    standard,
  );
  check('a word beginning with a ligature is rewritten', outcome.kind === 'done', outcome.kind);

  if (outcome.kind === 'done') {
    const [after] = await operationsOf(outcome.bytes);
    check(
      'the letter inside the ligature survives the edit',
      after.text === 'Zile',
      `${String(after.text)} — "Zle" is the whole point of this check`,
    );

    /* And the line is still the width it was, so nothing beside it moved. */
    check(
      'the pen still ends where it did',
      Math.abs(after.bounds.width - before.bounds.width) < 0.01,
      `${before.bounds.width.toFixed(2)} → ${after.bounds.width.toFixed(2)}`,
    );
  }

  /* Typing inside the ligature is the same problem seen from the other side: the
     glyph is opened up, and both of its letters have to come back around what
     was typed. */
  const inside = await applyRetype(
    source,
    { page: 1, rect: before.bounds, before: 'file', after: 'fXile' },
    standard,
  );
  if (inside.kind === 'done') {
    const [after] = await operationsOf(inside.bytes);
    check('text typed inside a ligature lands where it was typed', after.text === 'fXile', String(after.text));
  } else {
    check('text typed inside a ligature lands where it was typed', false, inside.kind);
  }

  /* An edit that never touches the glyph must not be widened into one. */
  const elsewhere = await applyRetype(
    source,
    { page: 1, rect: before.bounds, before: 'file', after: 'fila' },
    standard,
  );
  if (elsewhere.kind === 'done') {
    const [after] = await operationsOf(elsewhere.bytes);
    check('an edit beside the ligature leaves it alone', after.text === 'fila', String(after.text));
  } else {
    check('an edit beside the ligature leaves it alone', false, elsewhere.kind);
  }
}

const failed = checks.filter((c) => !c.passed);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
process.exit(failed.length === 0 ? 0 : 1);
