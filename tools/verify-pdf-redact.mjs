/**
 * Checking that deleted text **really leaves the file**.
 *
 * A black rectangle over the text looks like deletion and passes every check that
 * looks at the picture. So no check here looks at the picture: the content stream
 * is decompressed and the byte sequence itself is searched for. If it is there,
 * the text comes out by selecting and copying, whatever is on screen.
 *
 * The second half of the check is refusal: when it cannot be guaranteed that
 * everything was removed, the document has to stay untouched and the reason has
 * to reach the user.
 *
 *   node tools/verify-pdf-redact.mjs
 */

import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFInvalidObject,
  PDFName,
  PDFRawStream,
  PDFString,
  decodePDFRawStream,
} from 'pdf-lib';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { makeUndecodablePdf } from './fixtures.mjs';
import './ts-resolve.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(resolve(ROOT, 'packages/editor-pdf/package.json'));

const { applyRedactions, elsewhereWarning, previewRedaction, refusalWarning, sameAddressWarning } = await import(
  pathToFileURL(resolve(ROOT, 'packages/editor-pdf/src/redact.ts')).href
);
const { readPageContent, contentsOf } = await import(
  pathToFileURL(resolve(ROOT, 'packages/editor-pdf/src/content.ts')).href
);
const { standardWidths } = await import(
  pathToFileURL(resolve(ROOT, 'packages/editor-pdf/src/text.ts')).href
);

const checks = [];
function check(name, passed, detail = '') {
  checks.push({ name, passed, detail });
  console.log(`[${passed ? '  ok  ' : ' FAIL '}] ${name}${detail ? `  — ${detail}` : ''}`);
}

const FILES = {
  sans: 'LiberationSans-Regular.ttf',
  'sans-bold': 'LiberationSans-Bold.ttf',
  'sans-italic': 'LiberationSans-Italic.ttf',
};
const loadFont = async (face) =>
  new Uint8Array(await readFile(require.resolve(`pdfjs-dist/standard_fonts/${FILES[face]}`)));

const standard = await standardWidths(loadFont);

/* ── fixtures ────────────────────────────────────────────────────────── */

/** A PDF with known text in known places. */
function buildPdf({ font = '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>', extra = '' } = {}) {
  const stream = [
    'BT /F1 12 Tf',
    '30 150 Td (Secret: 12345) Tj',
    '0 -30 Td [(Remains ) -200 (untouched)] TJ',
    'ET',
    extra,
  ].join('\n');

  const objects = [
    '<</Type/Catalog/Pages 2 0 R>>',
    '<</Type/Pages/Kids[3 0 R]/Count 1>>',
    '<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 200]/Contents 4 0 R' +
      '/Resources<</Font<</F1 5 0 R>>/XObject<</X1 6 0 R>>>>>>',
    `<</Length ${stream.length}>>\nstream\n${stream}\nendstream`,
    font,
    '<</Type/XObject/Subtype/Form/BBox[0 0 40 20]/Matrix[1 0 0 1 200 20]/Length 0>>\nstream\n\nendstream',
  ];

  let pdf = '%PDF-1.4\n';
  const offsets = [];
  objects.forEach((body, index) => {
    offsets.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefStart = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return new TextEncoder().encode(pdf);
}


const encode = (text) => new TextEncoder().encode(text);

/** The raw content stream of the first page, decompressed. */
async function streamOf(bytes) {
  const doc = await PDFDocument.load(bytes);
  return new TextDecoder('latin1').decode(contentsOf(doc.getPages()[0]));
}

/* ── reading the positions ───────────────────────────────────────────── */

const source = buildPdf();
const doc = await PDFDocument.load(source);
const page = doc.getPages()[0];
const content = readPageContent(page, standard);

check('the text operators were found', content.operations.length === 2, `${content.operations.length}`);

const glyphs = content.operations
  .flatMap((op) => op.parts)
  .filter((part) => part.kind === 'glyphs')
  .flatMap((part) => part.glyphs);

const text = glyphs.map((g) => String.fromCharCode(g.code)).join('');
check('the glyphs were read in the right order', text === 'Secret: 12345Remains untouched', text);

const first = glyphs[0];
check(
  'the first glyph sits where Td put it',
  Math.abs(first.box.x - 30) < 0.01 && first.box.y < 150 && first.box.y + first.box.height > 150,
  `x ${first.box.x.toFixed(1)}, y ${first.box.y.toFixed(1)}–${(first.box.y + first.box.height).toFixed(1)}`,
);

/* The width of "S" in Helvetica is 667/1000; Liberation Sans has to agree. */
check(
  'the standard font was measured, not guessed',
  Math.abs(first.advance - (667 / 1000) * 12) < 0.05,
  `${first.advance.toFixed(3)} pt`,
);

/* ── deletion ────────────────────────────────────────────────────────── */

/** A rectangle spanning the given glyphs, with a little air on every side. */
function around(chosen, pad = 0.4) {
  const left = Math.min(...chosen.map((g) => g.box.x));
  const right = Math.max(...chosen.map((g) => g.box.x + g.box.width));
  const bottom = Math.min(...chosen.map((g) => g.box.y));
  const top = Math.max(...chosen.map((g) => g.box.y + g.box.height));
  return { x: left - pad, y: bottom - pad, width: right - left + pad * 2, height: top - bottom + pad * 2 };
}

// Over the number alone, without the word "Secret:" in front of it. The air
// around the rectangle is deliberate: a drag by hand is never pixel-exact, and
// the neighbouring letters have to survive anyway.
const rect = around(glyphs.filter((g) => g.code >= 0x31 && g.code <= 0x35));

const preview = previewRedaction(page, [rect], standard);
check('the preview announces exactly five glyphs', preview.glyphs === 5, `${preview.glyphs}`);
check('the preview reports no obstacle', preview.obstacles.length === 0);

const redacted = await applyRedactions(source, [{ id: 'r1', page: 1, rect }], standard);
check('five glyphs were removed', redacted.removed === 5, `${redacted.removed}`);
check('nothing was refused', redacted.refused.length === 0, JSON.stringify(redacted.refused));

const after = await streamOf(redacted.bytes);

/*
 * This is the check this file exists for. The byte sequence itself is searched
 * for, in both forms text is written in — plain and hexadecimal.
 */
check('the number is no longer there as text', !after.includes('12345'));
check('the number is not there in hex either', !/3132333435/i.test(after));

/*
 * And in the whole file, not only in the stream that gets drawn. A new stream
 * with a redirected `/Contents` would leave the old one orphaned: nobody draws
 * it, but the bytes are still there and come out with the first tool that
 * decompresses streams.
 */
check(
  'the number is nowhere in the file, not even in an abandoned object',
  !new TextDecoder('latin1').decode(redacted.bytes).includes('12345'),
);

const reloaded = await PDFDocument.load(redacted.bytes);
const afterContent = readPageContent(reloaded.getPages()[0], standard);
const afterGlyphs = afterContent.operations
  .flatMap((op) => op.parts)
  .filter((part) => part.kind === 'glyphs')
  .flatMap((part) => part.glyphs);
const afterText = afterGlyphs.map((g) => String.fromCharCode(g.code)).join('');

check('the rest of the line is untouched', afterText === 'Secret: Remains untouched', afterText);

/*
 * Deleting the middle of a line has to leave the rest in place. Without an
 * adjustment in the `TJ` array everything after the deletion would slide left.
 */
const beforeSecondLine = glyphs.find((g) => g.code === 0x52); // 'R' from "Remains"
const afterSecondLine = afterGlyphs.find((g) => g.code === 0x52);
check(
  'the second line did not move',
  Math.abs(beforeSecondLine.box.x - afterSecondLine.box.x) < 0.01 &&
    Math.abs(beforeSecondLine.box.y - afterSecondLine.box.y) < 0.01,
  `${beforeSecondLine.box.x.toFixed(2)} → ${afterSecondLine.box.x.toFixed(2)}`,
);

/* ── deleting the middle of a word ───────────────────────────────────── */

// Over "ecr" inside "Secret" — the hardest case, because the string has to be cut apart.
const midRect = around(glyphs.slice(1, 4));

const middle = await applyRedactions(source, [{ id: 'r2', page: 1, rect: midRect }], standard);
const middleContent = readPageContent((await PDFDocument.load(middle.bytes)).getPages()[0], standard);
const middleText = middleContent.operations
  .flatMap((op) => op.parts)
  .filter((part) => part.kind === 'glyphs')
  .flatMap((part) => part.glyphs)
  .map((g) => String.fromCharCode(g.code))
  .join('');
check('the middle of a word can be cut out', middleText === 'Set: 12345Remains untouched', middleText);

const tail = middleContent.operations[0].parts
  .filter((p) => p.kind === 'glyphs')
  .flatMap((p) => p.glyphs)
  .find((g) => g.code === 0x3a); // ':'
const tailBefore = glyphs.find((g) => g.code === 0x3a);
check(
  'the rest of the word stays in place',
  Math.abs(tail.box.x - tailBefore.box.x) < 0.01,
  `${tailBefore.box.x.toFixed(2)} → ${tail.box.x.toFixed(2)}`,
);

/* ── refusal ─────────────────────────────────────────────────────────── */

// Times with no widths table: the metrics are unknown, so nothing may be touched.
const unknownFont = buildPdf({ font: '<</Type/Font/Subtype/Type1/BaseFont/Times-Roman>>' });
const refusedFont = await applyRedactions(unknownFont, [{ id: 'r3', page: 1, rect }], standard);
check('an unknown font stops the deletion', refusedFont.refused.length === 1, refusedFont.refused[0]?.reason ?? '');
check('a refused document stays identical byte for byte', refusedFont.bytes === unknownFont);

// A Form XObject over the area: the text inside it cannot be seen from here.
const withForm = buildPdf({ extra: 'q 1 0 0 1 0 0 cm /X1 Do Q' });
const overForm = { x: 205, y: 25, width: 20, height: 10 };
const refusedForm = await applyRedactions(withForm, [{ id: 'r4', page: 1, rect: overForm }], standard);
check(
  'a Form XObject over the area stops the deletion',
  refusedForm.refused.length === 1,
  refusedForm.refused[0]?.reason ?? '',
);

// That same XObject elsewhere on the page must not get in the way.
const elsewhere = await applyRedactions(withForm, [{ id: 'r5', page: 1, rect }], standard);
check(
  'an XObject outside the area does not interfere',
  elsewhere.refused.length === 0 && elsewhere.removed === 5,
  `${elsewhere.removed} removed, ${elsewhere.refused.length} refused`,
);

/* ── nothing to delete ───────────────────────────────────────────────── */

const empty = await applyRedactions(source, [], standard);
check('with no areas the document is not rewritten', empty.bytes === source && empty.removed === 0);

const miss = await applyRedactions(
  source,
  [{ id: 'r6', page: 1, rect: { x: 250, y: 10, width: 20, height: 10 } }],
  standard,
);
check('an area with no text leaves the document alone', miss.bytes === source && miss.removed === 0);

/* ── a page that cannot be read at all ───────────────────────────────── */

/*
 * The refusal that was missing. A stream nothing can decode used to escape as an
 * exception out of the whole save — so the person lost the annotations they had
 * made along with the redaction, and was told `Unknown compression method in
 * flate stream: 169, 191`, which names nothing they can act on.
 *
 * The rule for this case was already written down for every other one: if it
 * cannot be guaranteed that the text is gone, the document stays exactly as it
 * was and the reason reaches the user.
 */
const undecodable = makeUndecodablePdf();
let broke = null;
let outcome = null;
try {
  outcome = await applyRedactions(
    undecodable,
    [{ id: 'r7', page: 1, rect: { x: 0, y: 0, width: 300, height: 200 } }],
    standard,
  );
} catch (error) {
  broke = error.message;
}

check('a page nothing can decode does not throw', broke === null, broke ?? 'it refused instead');

/* The preview is what the person sees *before* confirming, and it reads the
   same page the same way — so it has to answer the same, and not throw. */
let previewBroke = null;
let blindPreview = null;
try {
  const blind = await PDFDocument.load(undecodable);
  blindPreview = previewRedaction(blind.getPages()[0], [{ x: 0, y: 0, width: 300, height: 200 }], standard);
} catch (error) {
  previewBroke = error.message;
}
check(
  'and the preview shown before confirming says so rather than throwing',
  previewBroke === null && blindPreview?.glyphs === 0 && blindPreview.obstacles.length === 1,
  previewBroke ?? JSON.stringify(blindPreview?.obstacles ?? []),
);
check(
  'it is refused, and the document is left exactly as it was',
  outcome?.refused.length === 1 && outcome.refused[0].page === 1 && outcome.bytes === undecodable,
  JSON.stringify(outcome?.refused ?? []),
);
check(
  'and the refusal reaches the user as a sentence',
  refusalWarning(outcome?.refused ?? []).some((line) => /Page 1 was left untouched/.test(line)),
  refusalWarning(outcome?.refused ?? [])[0] ?? 'nothing was said',
);

/* ── the other copies of the words ───────────────────────────────────── */

/*
 * The same secret written everywhere a PDF keeps words nobody sees: a link over
 * it, whose action is an object of its own; a highlight with the words in its
 * comment, and its popup; the text a reader copies instead of the glyphs, in the
 * stream, in the resources and in the structure tree; and a stream from an
 * earlier save that nothing points at.
 *
 * Beside it a line that stays, with all of the same — which is what shows that
 * the cleaning knows one from the other.
 */
const SECRET = 'tajna.osoba@primjer.hr';
const KEPT = 'javna.osoba@primjer.hr';

async function buildTagged({ second = `mailto:${KEPT}`, after = `${second}?next`, contentsArray = false } = {}) {
  const pdf = await PDFDocument.load(buildPdf());
  const { context } = pdf;
  const pdfPage = pdf.getPages()[0];
  const str = (value) => PDFHexString.fromText(value);
  const hex = (value) => `<FEFF${[...value].map((c) => c.charCodeAt(0).toString(16).padStart(4, '0')).join('')}>`;

  const stream = [
    'BT /F1 12 Tf 30 150 Td',
    `/P <</ActualText ${hex(`${SECRET} outer`)}>> BDC /Span <</MCID 0 /X true /ActualText ${hex(SECRET)}>> BDC (${SECRET}) Tj EMC EMC`,
    `/Span <</ActualText ${hex(`${SECRET} point`)}>> DP`,
    '0 -30 Td',
    `/Span <</MCID 1 /ActualText ${hex(KEPT)}>> BDC (${KEPT}) Tj EMC`,
    '0 -30 Td',
    '/Span /P0 BDC (named) Tj EMC',
    'ET',
  ].join('\n');
  const half = stream.indexOf('0 -30 Td');
  const part = (text) => context.register(context.stream(text));
  pdfPage.node.set(
    PDFName.of('Contents'),
    contentsArray ? context.register(context.obj([part(stream.slice(0, half)), part(stream.slice(half))])) : part(stream),
  );
  pdfPage.node.Resources().set(PDFName.of('Properties'), context.obj({ P0: { MCID: 2, ActualText: str(`${SECRET} named`) } }));
  pdfPage.node.set(PDFName.of('PieceInfo'), context.obj({ Maker: { Private: str(`${SECRET} pieceinfo`) } }));

  const link = (y, uri, next) =>
    context.register(
      context.obj({
        Type: 'Annot', Subtype: 'Link', Rect: [28, y - 4, 170, y + 11],
        A: context.register(context.obj({ S: 'URI', URI: PDFString.of(uri), Next: { S: 'URI', URI: PDFString.of(next) } })),
      }),
    );
  pdfPage.node.set(PDFName.of('Thumb'), context.register(context.stream(`${SECRET} thumb`)));
  const links = [link(150, `mailto:${SECRET}`, `mailto:${SECRET}?next`), link(120, second, after)];
  const highlight = context.nextRef();
  const popup = context.register(context.obj({ Type: 'Annot', Subtype: 'Popup', Rect: [200, 150, 260, 190], Parent: highlight }));
  context.assign(
    highlight,
    context.obj({
      Type: 'Annot', Subtype: 'Highlight', Rect: [28, 146, 170, 161], Popup: popup,
      QuadPoints: [28, 161, 170, 161, 28, 146, 170, 146], Contents: str(`${SECRET} comment`),
    }),
  );
  /* An underline whose popup is on no page, with a reply to it; and a highlight
     whose rectangle takes in both lines and which marks only the second. */
  const underline = context.nextRef();
  const hiddenPopup = context.register(context.obj({ Type: 'Annot', Subtype: 'Popup', Rect: [0, 0, 9, 9], Contents: str(`${SECRET} popup`) }));
  context.assign(underline, context.obj({ Type: 'Annot', Subtype: 'Underline', Rect: [28, 146, 170, 161], Popup: hiddenPopup, Contents: str(`${SECRET} underline`) }));
  const reply = context.register(context.obj({ Type: 'Annot', Subtype: 'Text', Rect: [0, 0, 9, 9], IRT: underline, Contents: str(`${SECRET} reply`) }));
  const wide = context.register(
    context.obj({
      Type: 'Annot', Subtype: 'Highlight', Rect: [28, 116, 170, 161],
      QuadPoints: [28, 131, 170, 131, 28, 116, 170, 116], Contents: str(`${KEPT} wide`),
    }),
  );
  pdfPage.node.set(PDFName.of('Annots'), context.obj([...links, highlight, popup, underline, reply, wide]));

  const root = context.nextRef();
  const element = (kid, words) => context.register(context.obj({ S: 'Span', P: root, Pg: pdfPage.ref, K: kid, ActualText: str(words), Alt: str(words) }));
  context.assign(
    root,
    context.obj({
      Type: 'StructTreeRoot',
      K: [
        /* The content under two elements, named the long way. */
        { S: 'P', ActualText: str(`${SECRET} above`), K: { S: 'L', E: str(`${SECRET} between`), K: element([{ Type: 'MCR', MCID: 0, Pg: pdfPage.ref }], `${SECRET} tree`) } },
        element(1, `${KEPT} tree`),
        element([{ Type: 'OBJR', Obj: links[0] }], `${SECRET} link`),
        /* In a circle, as a damaged file may have it. */
        root,
      ],
    }),
  );
  pdf.catalog.set(PDFName.of('StructTreeRoot'), root);

  context.register(context.stream(`(${SECRET} abandoned) Tj`));
  return pdf.save({ useObjectStreams: false });
}

/** Every string and every stream of the file, unpacked, as one text. */
async function everythingIn(bytes) {
  const pdf = await PDFDocument.load(bytes);
  const out = [];
  const walk = (object) => {
    if (object instanceof PDFString || object instanceof PDFHexString) out.push(object.decodeText());
    else if (object instanceof PDFDict) object.values().forEach(walk);
    else if (object instanceof PDFArray) object.asArray().forEach(walk);
    else if (object instanceof PDFRawStream) {
      walk(object.dict);
      const text = new TextDecoder('latin1').decode(decodePDFRawStream(object).decode());
      out.push(text);
      // The strings inside it as well, however they are written.
      for (const [, digits] of text.matchAll(/<([0-9A-Fa-f\s]+)>/g)) {
        out.push(Buffer.from(digits.replace(/\s/g, ''), 'hex').toString('latin1').replace(/\0/g, ''));
      }
    }
  };
  for (const [, object] of pdf.context.enumerateIndirectObjects()) walk(object);
  return out.join('\n');
}
const count = (text, word) => text.split(word).length - 1;

const overSecret = { x: 25, y: 145, width: 160, height: 16 };
for (const contentsArray of [false, true]) {
  const how = contentsArray ? ', the page in two streams behind a reference' : '';
  const tagged = await buildTagged({ contentsArray });
  const before = await everythingIn(tagged);
  const [secretBefore, keptBefore] = [count(before, SECRET), count(before, KEPT)];
  check(`the fixture holds the secret in many places${how}`, secretBefore >= 9 && keptBefore >= 4, `${secretBefore} and ${keptBefore}`);

  const said = previewRedaction((await PDFDocument.load(tagged)).getPages()[0], [overSecret], standard);
  check(`the preview counts the link, the highlight and the underline${how}`, said.attached === 3 && said.glyphs === SECRET.length, JSON.stringify(said));

  /* The named properties belong to the third line, so that one is cleared too. */
  const cleaned = await applyRedactions(
    tagged,
    [
      { id: 't1', page: 1, rect: overSecret },
      { id: 't2', page: 1, rect: { x: 25, y: 85, width: 160, height: 16 } },
    ],
    standard,
  );
  const after = await everythingIn(cleaned.bytes);
  check(`the secret is nowhere in the file, in no copy${how}`, count(after, SECRET) === 0, `${count(after, SECRET)} left`);
  check(`and every copy of the line that stays is there${how}`, count(after, KEPT) === keptBefore, `${count(after, KEPT)} of ${keptBefore}`);
  check(`what went is counted${how}`, cleaned.detached === 3 && cleaned.sameAddress === 0, `${cleaned.detached}, ${cleaned.sameAddress}`);
}

/* Over nothing but a link: a scan has its words in a picture. */
const bare = await PDFDocument.load(buildPdf());
bare.getPages()[0].node.set(
  PDFName.of('Annots'),
  bare.context.obj([{ Type: 'Annot', Subtype: 'Link', Rect: [200, 60, 280, 75], A: { S: 'URI', URI: PDFString.of(`mailto:${SECRET}`) } }]),
);
const bareCleaned = await applyRedactions(await bare.save({ useObjectStreams: false }), [{ id: 'b', page: 1, rect: { x: 195, y: 55, width: 90, height: 25 } }], standard);
check('a link over no text goes as well', bareCleaned.detached === 1 && count(await everythingIn(bareCleaned.bytes), SECRET) === 0);

/* The same address somewhere else is not ours to take, and is said. */
const twice = await applyRedactions(await buildTagged({ second: `mailto:${SECRET}` }), [{ id: 's', page: 1, rect: overSecret }], standard);
check('another link to the same address is left, and said', twice.sameAddress === 1 && sameAddressWarning(1).length === 1, `${twice.sameAddress}`);

const onward = await applyRedactions(await buildTagged({ second: 'https://example.com/', after: `mailto:${SECRET}?next` }), [{ id: 'o', page: 1, rect: overSecret }], standard);
check('also when it is where the link goes second', onward.sameAddress === 1, `${onward.sameAddress}`);

/* A line written anew is still the line the link belongs to. */
const anew = await applyRedactions(await buildTagged(), [{ id: 'n', page: 1, rect: overSecret, replaced: true }], standard);
const anewText = await everythingIn(anew.bytes);
check('a line written anew keeps its link', anew.detached === 0 && count(anewText, `mailto:${SECRET}`) === 2);
check('but not the words a reader would copy for the old one', count(anewText, `${SECRET} tree`) === 0);

/* The line below: its link reaches up to this one, as links do. */
const near = await applyRedactions(await buildTagged(), [{ id: 'e', page: 1, rect: { x: 25, y: 130.5, width: 160, height: 30 } }], standard);
check('a link that only touches the area stays', near.detached === 3 && count(await everythingIn(near.bytes), `mailto:${KEPT}`) === 2, `${near.detached}`);

const reaching = await applyRedactions(await buildTagged(), [{ id: 'f', page: 1, rect: { x: 25, y: 128, width: 160, height: 33 } }], standard);
check('one that the area takes a strip of goes', reaching.detached === 4, `${reaching.detached}`);

/* ── what must be refused, and not called done ───────────────────────── */

/*
 * Found by the independent review: each of these said the text was gone, and pdf.js
 * still read it.
 */
const wholePage = { id: 'w', page: 1, rect: { x: 0, y: 0, width: 300, height: 200 } };
async function withContent(stream, change = () => {}) {
  const pdf = await PDFDocument.load(buildPdf());
  const one = pdf.getPages()[0];
  one.node.set(PDFName.of('Contents'), pdf.context.register(pdf.context.stream(stream)));
  change(pdf, one);
  return pdf.save({ useObjectStreams: false });
}
const LINE = `BT /F1 12 Tf 30 150 Td (${SECRET}) Tj ET`;
const overArea = (subtype, looks) => (pdf, one) =>
  one.node.set(PDFName.of('Annots'), pdf.context.obj([pdf.context.register(pdf.context.obj({ Type: 'Annot', Subtype: subtype, Rect: [60, 145, 170, 165], ...(looks ? { AP: looks(pdf) } : {}) }))]));
const formWith = (pdf, stream, resources = {}) =>
  pdf.context.register(pdf.context.stream(stream, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 300, 200], Resources: resources }));
/** Something pdf-lib cannot make out, and pdf.js can. */
const broken = (pdf, stream, dict) =>
  pdf.context.register(PDFInvalidObject.of(encode(`<<${dict}/Length ${stream.length}/Broken abc>>\nstream\n${stream}\nendstream`)));
const BROKEN_FORM = '/Type/XObject/Subtype/Form/BBox[0 0 300 200]';
const TILE = { Type: 'Pattern', PatternType: 1, PaintType: 1, TilingType: 1, BBox: [0, 0, 9, 9], XStep: 9, YStep: 9 };
const offering = (kind, entries) => (pdf, one) => one.node.Resources().set(PDFName.of(kind), pdf.context.obj(entries(pdf)));
const inPattern = (pdf, one) =>
  one.node.Resources().set(PDFName.of('Pattern'), pdf.context.obj({ P1: pdf.context.register(pdf.context.stream('/X Do', { Type: 'Pattern', PatternType: 1, PaintType: 1, TilingType: 1, BBox: [0, 0, 9, 9], XStep: 9, YStep: 9, Resources: { XObject: { X: formWith(pdf, LINE) } } })) }));
for (const [what, bytes, rect = wholePage.rect] of [
  ['an encrypted document', await withContent(LINE, (pdf) => (pdf.context.trailerInfo.Encrypt = pdf.context.register(pdf.context.obj({ Filter: 'Standard' }))))],
  ['a number that is not one', await withContent(`BT /F1 12 Tf 30 150 Td [(${SECRET}) --20 (12)] TJ ET`)],
  ['a number with a minus inside it', await withContent(`BT /F1 12 Tf 30 15-0 Td (${SECRET}) Tj ET`)],
  ['a number with a minus inside it, in a matrix', await withContent(`BT /F1 12 Tf 1 0 0 1 30 1-50 Tm (${SECRET}) Tj ET`)],
  ['an operand too many', await withContent(`BT /F1 12 Tf 900 30 150 Td (${SECRET}) Tj ET`)],
  ['operands left to the next operator', await withContent(`BT /F1 12 Tf 30 150 n Td (${SECRET}) Tj ET`)],
  ['a name in a list of text', await withContent(`BT /F1 12 Tf 30 150 Td [/x (${SECRET})] TJ ET`)],
  ['an operator there is not', await withContent(`${LINE} 1 0 0 nothing`)],
  ['a string nothing closes', await withContent(`${LINE} BT (open`)],
  ['a picture with its own end inside it', await withContent(`BI /W 1 /H 9 /BPC 8 /CS /G ID ab EI (cd EI ${LINE}`)],
  ['a picture whose own end opens a string around the text', await withContent(`BI /W 1 /H 9 /BPC 8 /CS /G ID ab EI (cd EI ${LINE} ) n`)],
  ['two pictures, the first with no space before its end', await withContent(`BI /W 1 /H 2 /BPC 8 /CS /G ID abEI ${LINE} BI /W 1 /H 2 /BPC 8 /CS /G ID ab EI`)],
  ['two pictures, no space before either end', await withContent(`BI /W 1 /H 2 /BPC 8 /CS /G ID abEI ${LINE} BI /W 1 /H 2 /BPC 8 /CS /G ID a\0EI`)],
  ['a picture whose end runs into the next operator', await withContent(`BI /W 1 /H 2 /BPC 8 /CS /G ID abEIQ ${LINE} BI /W 1 /H 2 /BPC 8 /CS /G ID ab EI`)],
  ['the same in the second of three', await withContent(`BI /W 1 /H 2 /BPC 8 /CS /G ID ab EI BI /W 1 /H 2 /BPC 8 /CS /G ID abEIQ ${LINE} BI /W 1 /H 2 /BPC 8 /CS /G ID ab EI`)],
  ['a mask with text', await withContent(`/G0 gs ${LINE}`, (pdf, one) => one.node.Resources().set(PDFName.of('ExtGState'), pdf.context.obj({ G0: { SMask: { S: 'Alpha', G: formWith(pdf, LINE) } } })))],
  ['a pattern with text in a form of its own', await withContent(`/Pattern cs /P1 scn 0 0 9 9 re f ${LINE}`, inPattern)],
  ['the same pattern in a stroke', await withContent(`/Pattern CS /P1 SCN 0 0 9 9 re S ${LINE}`, inPattern)],
  ['a font never chosen beside a form somewhere else', await withContent(`/X1 Do BT 30 150 Td (${SECRET}) Tj ET`), { x: 20, y: 140, width: 160, height: 30 }],
  ['a shape that draws words over it', await withContent(LINE, overArea('Square', (pdf) => ({ N: formWith(pdf, LINE) })))],
  ['the same, one look of several', await withContent(LINE, overArea('Caret', (pdf) => ({ N: { On: formWith(pdf, LINE) } })))],
  ['a font chosen through the graphics state', await withContent(`/G0 gs ${LINE}`, (pdf, one) => one.node.Resources().set(PDFName.of('ExtGState'), pdf.context.obj({ G0: { Font: [one.node.Resources().lookup(PDFName.of('Font')).get(PDFName.of('F1')), 12] } })))],
  ['a page whose only stream cannot be made out', await withContent(LINE, (pdf, one) => one.node.set(PDFName.of('Contents'), broken(pdf, LINE, '')))],
  ['one stream of two that cannot', await withContent(LINE, (pdf, one) => one.node.set(PDFName.of('Contents'), pdf.context.obj([one.node.get(PDFName.of('Contents')), broken(pdf, LINE, '')])))],
  ['a form that cannot be made out', await withContent(`/X Do ${LINE}`, offering('XObject', (pdf) => ({ X: broken(pdf, LINE, BROKEN_FORM) })))],
  ['a list of them that cannot', await withContent(`/X Do ${LINE}`, (pdf, one) => one.node.Resources().set(PDFName.of('XObject'), pdf.context.register(PDFInvalidObject.of(encode('<</X 4 0 R/Broken abc>>')))))],
  ['a graphics state that cannot', await withContent(`/G0 gs ${LINE}`, offering('ExtGState', (pdf) => ({ G0: pdf.context.register(PDFInvalidObject.of(encode('<</ca 1/Broken abc>>'))) })))],
  ['a pattern that cannot', await withContent(`/Pattern cs /P1 scn 0 0 9 9 re f ${LINE}`, offering('Pattern', (pdf) => ({ P1: broken(pdf, LINE, '/PatternType 1') })))],
  ['a look that cannot', await withContent(LINE, overArea('Square', (pdf) => ({ N: broken(pdf, LINE, BROKEN_FORM) })))],
  ['a look that draws with something that cannot', await withContent(LINE, overArea('Square', (pdf) => ({ N: formWith(pdf, '/Y Do', { XObject: { Y: broken(pdf, LINE, BROKEN_FORM) } }) })))],
  ['a pattern called for by the second of two names', await withContent(`/Pattern cs /None /P1 scn 0 0 9 9 re f ${LINE}`, inPattern)],
  ['a pattern that says something else once a predictor is undone', await withContent(`/Pattern cs /P1 scn 0 0 9 9 re f ${LINE}`, offering('Pattern', (pdf) => ({ P1: pdf.context.register(pdf.context.stream('0 0 9 9 re f', { ...TILE, Resources: {}, DecodeParms: [null, { Predictor: 12 }] })) })))],
  ['a look packed under the short name of the key', await withContent(LINE, overArea('Square', (pdf) => ({ N: pdf.context.register(pdf.context.stream('packed', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 300, 200], Resources: {}, F: 'FlateDecode' })) })))],
  ['a pattern that draws with a pattern of the page', await withContent(`/Pattern cs /P1 scn 0 0 9 9 re f ${LINE}`, offering('Pattern', (pdf) => ({ P1: pdf.context.register(pdf.context.stream('/Pattern cs /P2 scn 0 0 9 9 re f', TILE)), P2: pdf.context.register(pdf.context.stream(LINE, TILE)) })))],
  ['the place in a line kept inside a text object', await withContent(`BT /F1 12 Tf 30 150 Td q 0 -100 Td (x) Tj Q (${SECRET}) Tj ET`)],
  ['text in a font never chosen', await withContent(`BT 30 150 Td (${SECRET}) Tj ET`)],
  ['a form field over it', await withContent(LINE, overArea('Widget'))],
  ['a text box over it', await withContent(LINE, overArea('FreeText'))],
]) {
  const shown = previewRedaction((await PDFDocument.load(bytes, { ignoreEncryption: true })).getPages()[0], [rect], standard);
  const done = await applyRedactions(bytes, [{ ...wholePage, rect }], standard);
  check(
    `${what} is refused, before and at the save`,
    shown.obstacles.length > 0 && done.refused.length === 1 && done.removed === 0 && done.bytes === bytes,
    done.refused[0]?.reason ?? `removed ${done.removed}`,
  );
}
const pictureFine = await applyRedactions(await withContent(`BI /W 1 /H 4 /BPC 8 /CS /G ID abcd EI ${LINE}`), [wholePage], standard);
check('an ordinary inline picture stands in nobody’s way', pictureFine.refused.length === 0 && pictureFine.removed === SECRET.length, JSON.stringify(pictureFine.refused));

/* And what looks like the things above and is not. */
for (const [what, bytes] of [
  ['a shape with a picture of its own that has no words', await withContent(LINE, overArea('Square', (pdf) => ({ N: formWith(pdf, '0 0 9 9 re S') })))],
  ['a mask with no words', await withContent(`/G0 gs ${LINE}`, (pdf, one) => one.node.Resources().set(PDFName.of('ExtGState'), pdf.context.obj({ G0: { SMask: { S: 'Alpha', G: formWith(pdf, '0 0 9 9 re f') } } })))],
  ['a pattern with resources of its own and no words', await withContent(`/Pattern cs /P1 scn 0 0 9 9 re f ${LINE}`, offering('Pattern', (pdf) => ({ P1: pdf.context.register(pdf.context.stream('/Cs1 cs 0 scn 0 0 9 9 re f', { ...TILE, Resources: {} })) })))],
  ['a place kept around a text object', await withContent(`q q ${LINE} Q Q BT ET q Q`)],
  ['a name that calls for nothing', await withContent(`/None Do /None gs ${LINE}`)],
  ['two ordinary pictures', await withContent(`BI /W 1 /H 4 /BPC 8 /CS /G ID abcd EI ${LINE} BI /W 1 /H 4 /BPC 8 /CS /G ID abcd\nEI`)],
]) {
  const done = await applyRedactions(bytes, [wholePage], standard);
  check(`${what}: the deletion goes through`, done.refused.length === 0 && done.removed === SECRET.length, done.refused[0]?.reason ?? '');
}

/* A line written anew is drawn whatever lies over the old one; refusing the old one
   would leave both. */
const under = await withContent(LINE, overArea('Watermark'));
const underDone = await applyRedactions(under, [{ ...wholePage, replaced: true }], standard);
check('a line written anew under a watermark does not leave the old one', underDone.refused.length === 0 && underDone.removed === SECRET.length, underDone.refused[0]?.reason ?? '');

/* A link that begins just under the top of the area, with the letters inside it. */
const edge = await withContent(LINE, (pdf, one) =>
  one.node.set(PDFName.of('Annots'), pdf.context.obj([pdf.context.register(pdf.context.obj({ Type: 'Annot', Subtype: 'Link', Rect: [30, 153, 180, 165], A: { S: 'URI', URI: PDFString.of(`mailto:${SECRET}`) } }))])));
const edgeDone = await applyRedactions(edge, [{ ...wholePage, rect: { x: 20, y: 140, width: 270, height: 13.9 } }], standard);
check('a link over a removed letter goes, however little of it the area takes', edgeDone.detached === 1 && edgeDone.removed === SECRET.length, `${edgeDone.detached}, ${edgeDone.removed}`);

/* An element of the structure that hangs in two places. */
const forked = await withContent(`/Span <</MCID 0>> BDC ${LINE} EMC`, (pdf, one) => {
  const leaf = pdf.context.register(pdf.context.obj({ S: 'Span', Pg: one.ref, K: 0 }));
  const branch = (text) => pdf.context.register(pdf.context.obj({ S: 'P', ActualText: PDFString.of(text), K: [leaf] }));
  pdf.catalog.set(PDFName.of('StructTreeRoot'), pdf.context.obj({ K: [branch(SECRET), branch(SECRET)] }));
});
const forkedDone = await applyRedactions(forked, [wholePage], standard);
check('both places an element hangs in lose its words', count(await everythingIn(forked), SECRET) === 3 && count(await everythingIn(forkedDone.bytes), SECRET) === 0);

/* Bytes pdf-lib cannot parse are looked through for what they point at, in time
   that grows with their length and not with its square. */
const unreadable = new TextDecoder('latin1').decode(await withContent(LINE)).replace('%%EOF', '');
const digits = encode(`${unreadable}\n99 0 obj\n<</Broken abc /X ${'1'.repeat(150_000)}>>\nendobj\n%%EOF\n`);
const digitsDoc = await PDFDocument.load(digits);
digitsDoc.catalog.set(PDFName.of('Names'), [...digitsDoc.context.enumerateIndirectObjects()].find(([ref]) => ref.objectNumber === 99)?.[0] ?? PDFName.of('missing'));
const digitsBytes = await digitsDoc.save({ useObjectStreams: false });
const began = performance.now();
const digitsDone = await applyRedactions(digitsBytes, [wholePage], standard);
const took = performance.now() - began;
check('a long number where nothing can be parsed does not stop the save', digitsDone.removed === SECRET.length && digitsBytes.length > 150_000 && took < 5000, `${Math.round(took)} ms`);

/* A text box the person has deleted in the editor is gone before the deletion. */
const boxed = await withContent(LINE, overArea('FreeText'));
const boxedPage = (await PDFDocument.load(boxed)).getPages()[0];
const boxRef = boxedPage.node.lookup(PDFName.of('Annots')).get(0);
check(
  'a text box already deleted in the editor does not count',
  previewRedaction(boxedPage, [wholePage.rect], standard, new Set([`${boxRef.objectNumber}R`])).obstacles.length === 0,
);

/* ── what must not be touched ────────────────────────────────────────── */

/** Two pages, `change` deciding what they share. */
async function twoPages(change) {
  const pdf = await PDFDocument.load(buildPdf());
  const first = pdf.getPages()[0];
  const second = pdf.addPage([300, 200]);
  second.node.set(PDFName.of('Resources'), first.node.Resources());
  const part = (text) => pdf.context.register(pdf.context.stream(text));
  change(pdf, first, second, part);
  return pdf.save({ useObjectStreams: false });
}
const secondOf = async (bytes) => new TextDecoder('latin1').decode(contentsOf((await PDFDocument.load(bytes)).getPages()[1]));

const shared = await twoPages((pdf, first, second, part) => {
  const head = part('BT /F1 12 Tf 30 180 Td (letterhead) Tj ET');
  first.node.set(PDFName.of('Contents'), pdf.context.obj([head, part(LINE)]));
  second.node.set(PDFName.of('Contents'), pdf.context.obj([head, part('BT /F1 12 Tf 30 150 Td (second) Tj ET')]));
});
const sharedDone = await applyRedactions(shared, [{ id: 'p', page: 1, rect: overSecret }], standard);
check('a stream another page draws as well is left as it was', (await secondOf(sharedDone.bytes)) === (await secondOf(shared)));
check('and the secret is gone from the page all the same', count(await everythingIn(sharedDone.bytes), SECRET) === 0);

const crooked = await twoPages((pdf, first, second, part) => {
  first.node.set(PDFName.of('Contents'), part(LINE));
  const content = part('BT /F1 12 Tf 30 150 Td (second) Tj ET');
  second.node.set(PDFName.of('Contents'), content);
  first.node.set(
    PDFName.of('Annots'),
    pdf.context.obj([pdf.context.register(pdf.context.obj({ Type: 'Annot', Subtype: 'Highlight', Rect: [28, 146, 170, 161], Popup: content }))]),
  );
});
const crookedDone = await applyRedactions(crooked, [{ id: 'c', page: 1, rect: overSecret }], standard);
check('what a highlight calls its popup and is not one is not deleted', crookedDone.detached === 1 && (await secondOf(crookedDone.bytes)) === (await secondOf(crooked)));

/* ── what is left, and said ──────────────────────────────────────────── */

const titled = await withContent(LINE, (pdf) => {
  pdf.setTitle(`Mail to ${SECRET}`);
  const outline = pdf.context.nextRef();
  pdf.context.assign(outline, pdf.context.obj({ First: { Title: PDFHexString.fromText(SECRET), Parent: outline } }));
  pdf.catalog.set(PDFName.of('Outlines'), outline);
});
/* Programs for layout put a picture of the first page into what the document says of itself. */
for (const [what, said, stays] of [['with a picture in it', '<xmp:Thumbnails>…</xmp:Thumbnails>', false], ['in words alone', '<dc:title>…</dc:title>', true]]) {
  const about = await withContent(LINE, (pdf) => pdf.catalog.set(PDFName.of('Metadata'), pdf.context.register(pdf.context.stream(said, { Type: 'Metadata', Subtype: 'XML' }))));
  const aboutDone = await PDFDocument.load((await applyRedactions(about, [wholePage], standard)).bytes);
  check(`metadata ${what} ${stays ? 'stays' : 'goes'}`, aboutDone.catalog.has(PDFName.of('Metadata')) === stays);
}

/* A font has the letters written in it and a table that says which. One nothing is
   written in any more goes; the page goes on choosing it, so something has to be there. */
{
  const table = (pdf, says) => pdf.context.register(pdf.context.stream(`1 beginbfchar <01> <0041> endbfchar % ${says}`));
  const own = (pdf, says) => ({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica', ToUnicode: table(pdf, says) });
  const inFonts = await withContent(
    `BT /Own 12 Tf 30 150 Td (${SECRET}) Tj /Direct 12 Tf 0 -2 Td (${SECRET}) Tj /Both 12 Tf 0 -2 Td (${SECRET}) Tj 0 -60 Td (stays) Tj ET /X Do`,
    (pdf, one) => {
      const fonts = one.node.Resources().lookup(PDFName.of('Font'));
      const set = (key, value) => fonts.set(PDFName.of(key), value);
      set('Own', pdf.context.register(pdf.context.obj(own(pdf, 'OWN'))));
      set('Direct', pdf.context.obj(own(pdf, 'DIRECT')));
      set('Both', pdf.context.register(pdf.context.obj(own(pdf, 'BOTH'))));
      const inForm = pdf.context.register(pdf.context.obj(own(pdf, 'INFORM')));
      set('InForm', inForm);
      const form = pdf.context.register(pdf.context.stream('BT /InForm 9 Tf (x) Tj ET', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 9, 9] }));
      one.node.Resources().set(PDFName.of('XObject'), pdf.context.obj({ X: form }));
    },
  );
  const area = { id: 'font', page: 1, rect: { x: 20, y: 140, width: 270, height: 30 } };
  const fontsDone = await applyRedactions(inFonts, [area], standard);
  const left = await everythingIn(fontsDone.bytes);
  check(
    'the font only the deleted text was in goes, and the others stay',
    fontsDone.removed === 3 * SECRET.length && ['OWN', 'DIRECT'].every((w) => count(left, w) === 0) && ['BOTH', 'INFORM'].every((w) => count(left, w) === 1),
    JSON.stringify(fontsDone.refused),
  );

  /* A form that chooses no font writes in the one the page had chosen, and so does one
     that puts its own back. */
  const lent = await withContent(
    `BT /Lent 12 Tf 30 150 Td (${SECRET}) Tj ET /Outer Do BT /Not 12 Tf 30 150 Td (${SECRET}) Tj ET /Chooses Do`,
    (pdf, one) => {
      const form = (content, XObject) =>
        pdf.context.register(
          pdf.context.stream(content, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 9, 9], Resources: XObject ? { XObject } : {} }),
        );
      const fonts = one.node.Resources().lookup(PDFName.of('Font'));
      for (const key of ['Lent', 'Not']) fonts.set(PDFName.of(key), pdf.context.register(pdf.context.obj(own(pdf, key.toUpperCase()))));
      const inner = form('q BT /F 9 Tf (x) Tj ET Q BT (x) Tj ET');
      one.node.Resources().set(PDFName.of('XObject'), pdf.context.obj({ Outer: form('/Inner Do', { Inner: inner }), Chooses: form("BT /F 9 Tf (it's) Tj ET") }));
    },
  );
  const lentDone = await applyRedactions(lent, [area], standard);
  const lentLeft = await everythingIn(lentDone.bytes);
  check(
    'a font stays that something drawn from the page writes in without choosing it',
    lentDone.removed === 2 * SECRET.length && count(lentLeft, 'LENT') === 1 && count(lentLeft, 'NOT') === 0,
    JSON.stringify([lentDone.refused, count(lentLeft, 'LENT'), count(lentLeft, 'NOT')]),
  );

  const again = await applyRedactions(fontsDone.bytes, [{ id: 'again', page: 1, rect: { x: 20, y: 60, width: 270, height: 40 } }], standard);
  check('and text can be deleted from that page again', again.refused.length === 0 && again.removed === 5, again.refused[0]?.reason ?? `${again.removed}`);
}

const titledDone = await applyRedactions(titled, [wholePage], standard);
check('words still in the title and in a bookmark are said', titledDone.elsewhere.join() === 'properties,bookmarks' && elsewhereWarning(titledDone.elsewhere).length === 1, titledDone.elsewhere.join());
const short = await applyRedactions(
  await withContent('BT /F1 12 Tf 30 150 Td (Ana Kos o radu) Tj ET', (pdf) => pdf.setTitle('Ugovor Ana  Kos')),
  [wholePage],
  standard,
);
check('a short name in the title is said as well', short.elsewhere.join() === 'properties', short.elsewhere.join());
const common = await applyRedactions(
  await withContent('BT /F1 12 Tf 30 150 Td (Ana Kos o radu) Tj ET', (pdf) => pdf.setTitle('Ugovor o radu')),
  [wholePage],
  standard,
);
check('two short words that are no name are not', common.elsewhere.length === 0, common.elsewhere.join());
check('and nothing is said where they are nowhere else', pictureFine.elsewhere.length === 0 && elsewhereWarning([]).length === 0);

/* ── outcome ─────────────────────────────────────────────────────────── */

const failed = checks.filter((c) => !c.passed);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
process.exit(failed.length === 0 ? 0 : 1);
