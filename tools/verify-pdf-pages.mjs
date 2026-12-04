/**
 * Checking the page operations.
 *
 * The UI shows a thumbnail vanishing or turning. That proves nothing about the
 * file — here the written PDF is parsed again and inspected for how many pages it
 * has, in what order and at what rotation. Alongside that comes the thing most
 * easily overlooked: that an annotation stays with ITS OWN page even after the
 * pages have been reordered.
 *
 * And that a deleted page is really out of the file. A page that is not shown passes
 * every check that looks at the pages, so for that every object in the file is
 * searched for what the page said.
 *
 *   node tools/verify-pdf-pages.mjs
 */

import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNull,
  PDFRawStream,
  PDFRef,
  PDFString,
  decodePDFRawStream,
} from 'pdf-lib';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { makeMultiPagePdf } from './fixtures.mjs';
import './ts-resolve.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(resolve(ROOT, 'packages/editor-pdf/package.json'));
const FONT_FILES = {
  sans: 'LiberationSans-Regular.ttf',
  'sans-bold': 'LiberationSans-Bold.ttf',
  'sans-italic': 'LiberationSans-Italic.ttf',
};
const {
  saveDocument,
  identityPlan,
  movePage,
  removePage,
  rotatePage,
  isIdentity,
  pageMapOf,
  mergeInto,
  extractPages,
  parseRanges,
} = await import(pathToFileURL(resolve(ROOT, 'packages/editor-pdf/src/document.ts')).href);
const { contentsOf } = await import(pathToFileURL(resolve(ROOT, 'packages/editor-pdf/src/content.ts')).href);

const checks = [];
function check(name, passed, detail = '') {
  checks.push({ name, passed, detail });
  console.log(`[${passed ? '  ok  ' : ' FAIL '}] ${name}${detail ? `  — ${detail}` : ''}`);
}

const SOURCE = new TextEncoder().encode(makeMultiPagePdf(3));
const PAGE_COUNT = 3;

/** Returns the content text of each page — that is how we know which one is really where. */
async function pageLabels(bytes) {
  const doc = await PDFDocument.load(bytes);
  const labels = [];
  for (const page of doc.getPages()) {
    const contents = page.node.Contents();
    const stream = contents?.getContentsString?.() ?? '';
    const match = /\(PAGE (\d+)\)/.exec(stream);
    labels.push(match ? Number(match[1]) : 0);
  }
  return labels;
}

async function rotations(bytes) {
  const doc = await PDFDocument.load(bytes);
  return doc.getPages().map((p) => p.getRotation().angle);
}

/* ── the pure plan functions ─────────────────────────────────────────── */

const base = identityPlan(3);
check('the initial plan is untouched', isIdentity(base, 3), JSON.stringify(base.map((e) => e.source)));

check(
  'rotation adds up modulo 360',
  rotatePage(rotatePage(rotatePage(rotatePage(base, 0, 90), 0, 90), 0, 90), 0, 90)[0].rotate === 0,
);
check('rotating left gives 270, not -90', rotatePage(base, 0, -90)[0].rotate === 270);
check(
  'the last page cannot be deleted',
  removePage(identityPlan(1), 0).length === 1,
  'a document with no pages is not a valid PDF',
);
check('a move out of bounds leaves the plan alone', movePage(base, 0, -1) === base);

/* ── deletion ────────────────────────────────────────────────────────── */

{
  const plan = removePage(base, 1); // removes page 2
  const { bytes, lost } = await saveDocument(SOURCE, plan, [], PAGE_COUNT);
  const labels = await pageLabels(bytes);
  check('the deletion leaves two pages', labels.length === 2, labels.join(', '));
  check('pages 1 and 3 are what remain', labels.join(',') === '1,3', labels.join(','));
  check('deletion reports no loss', lost.length === 0, lost.join(' | ') || 'nothing');
}

/* ── rotation ────────────────────────────────────────────────────────── */

{
  const plan = rotatePage(rotatePage(base, 0, 90), 2, 180);
  const { bytes, lost } = await saveDocument(SOURCE, plan, [], PAGE_COUNT);
  const angles = await rotations(bytes);
  check('the rotations were written into the file', angles.join(',') === '90,0,180', angles.join(','));
  check('rotation reports no loss', lost.length === 0, lost.join(' | ') || 'nothing');
}

/* ── reordering ──────────────────────────────────────────────────────── */

{
  // 1,2,3 → 3,1,2
  const plan = movePage(base, 2, -2);
  const { bytes, lost } = await saveDocument(SOURCE, plan, [], PAGE_COUNT);
  const labels = await pageLabels(bytes);
  check('reordering changes the real order', labels.join(',') === '3,1,2', labels.join(','));
  check('reordering reports no loss', lost.length === 0, lost.join(' | ') || 'nothing');
}

/* ── an annotation follows its own page ──────────────────────────────── */

{
  // A highlight on SOURCE page 3, which the reorder moves into first place.
  const annotation = {
    id: 'ann-on-the-third',
    kind: 'highlight',
    page: 3,
    color: [0.98, 0.79, 0.29],
    createdAt: Date.UTC(2026, 7, 15),
    quads: [{ x: 30, y: 100, width: 120, height: 20 }],
  };

  const plan = movePage(base, 2, -2); // 3,1,2
  check('the page map takes source 3 to position 0', pageMapOf(plan).get(3) === 0);

  const { bytes } = await saveDocument(SOURCE, plan, [annotation], PAGE_COUNT);
  const doc = await PDFDocument.load(bytes);
  const pages = doc.getPages();

  const annotated = pages.findIndex((page) => {
    const annots = page.node.lookup(PDFName.of('Annots'));
    return annots instanceof PDFArray && annots.size() > 0;
  });
  const labels = await pageLabels(bytes);
  check(
    'the annotation went with its page',
    annotated === 0 && labels[0] === 3,
    `annotation at position ${annotated}, where page ${labels[annotated] ?? '?'} sits`,
  );

  const annots = pages[0].node.lookup(PDFName.of('Annots'));
  const dict = annots instanceof PDFArray ? annots.lookup(0) : null;
  check(
    'it is still a valid highlight',
    dict instanceof PDFDict && dict.lookup(PDFName.of('Subtype'))?.asString?.() === '/Highlight',
  );
}

/* ── an annotation on a deleted page ─────────────────────────────────── */

{
  const annotation = {
    id: 'ann-on-the-deleted-one',
    kind: 'highlight',
    page: 2,
    color: [0.98, 0.79, 0.29],
    createdAt: Date.UTC(2026, 7, 15),
    quads: [{ x: 30, y: 100, width: 120, height: 20 }],
  };

  const plan = removePage(base, 1); // removes source page 2
  const { bytes } = await saveDocument(SOURCE, plan, [annotation], PAGE_COUNT);
  const doc = await PDFDocument.load(bytes);

  // An annotation from a page that is gone must not land on somebody else's page.
  const withAnnots = doc.getPages().filter((page) => {
    const annots = page.node.lookup(PDFName.of('Annots'));
    return annots instanceof PDFArray && annots.size() > 0;
  });
  check(
    'an annotation from a deleted page does not move elsewhere',
    withAnnots.length === 0,
    `${withAnnots.length} pages carry annotations`,
  );
}

/* ── page ranges ─────────────────────────────────────────────────────── */

{
  check('the range "1-3" expands', String(parseRanges('1-3', 5)) === '1,2,3');
  check('a list and a range together', String(parseRanges('1, 3-4', 5)) === '1,3,4');
  check('a reversed range is corrected', String(parseRanges('4-2', 5)) === '2,3,4');
  check('duplicates are merged', String(parseRanges('2,2,2-3', 5)) === '2,3');
  check('anything outside the document is dropped', String(parseRanges('0, 4, 99', 3)) === '');
  check('junk does not break the parsing', String(parseRanges('abc, , 2', 3)) === '2');
}

/* ── merging ─────────────────────────────────────────────────────────── */

{
  const other = new TextEncoder().encode(makeMultiPagePdf(2));
  // Inserted after the first page: 1, [A, B], 2, 3.
  const merged = await mergeInto(SOURCE, base, other, 1);

  check('the merge reports how many pages were added', merged.added === 2, `${merged.added}`);
  check('the plan grows', merged.plan.length === 5, `${merged.plan.length} pages`);
  check(
    'the merge reports what it does not carry over',
    merged.lost.some((m) => m.includes('bookmarks')),
    merged.lost.join(' | '),
  );

  const { bytes } = await saveDocument(merged.bytes, merged.plan, [], 5);
  const labels = await pageLabels(bytes);
  // The inserted pages come from the other document and carry their own labels 1 and 2.
  check('the inserted pages sit where they were asked to', String(labels) === '1,1,2,2,3', String(labels));
}

/* ── extraction ──────────────────────────────────────────────────────── */

{
  const { bytes: extracted } = await extractPages(SOURCE, base, [3, 1], [], PAGE_COUNT);
  const labels = await pageLabels(extracted);
  check('extraction respects the page order', String(labels) === '1,3', String(labels));

  const doc = await PDFDocument.load(extracted);
  check('the extracted document holds only the pages asked for', doc.getPageCount() === 2);

  // The original must not change — that is the difference between extracting and cutting.
  const original = await PDFDocument.load(SOURCE);
  check('the original stays untouched', original.getPageCount() === PAGE_COUNT);

  const rotated = rotatePage(base, 0, 90);
  const { bytes: withRotation } = await extractPages(SOURCE, rotated, [1], [], PAGE_COUNT);
  const rotatedDoc = await PDFDocument.load(withRotation);
  check(
    'extraction carries the rotation from the plan',
    rotatedDoc.getPage(0).getRotation().angle === 90,
    `${rotatedDoc.getPage(0).getRotation().angle}°`,
  );

  let refused = false;
  try {
    await extractPages(SOURCE, base, [99], [], PAGE_COUNT);
  } catch {
    refused = true;
  }
  check('an empty selection is refused', refused);
}

/* ── a deleted page is out of the file ───────────────────────────────── */

const loadFont = async (face) => new Uint8Array(await readFile(require.resolve(`pdfjs-dist/standard_fonts/${FONT_FILES[face]}`)));

/** A document from named objects: `@page2` in one is the reference to the one called that. */
function build(objects, trailer = '') {
  const names = Object.keys(objects);
  const linked = (body) => body.replace(/@(\w+)/g, (_, name) => `${names.indexOf(name) + 1} 0 R`);
  let pdf = '%PDF-1.7\n';
  const offsets = [];
  names.forEach((name, i) => {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${linked(objects[name])}\nendobj\n`;
  });
  const start = pdf.length;
  pdf += `xref\n0 ${names.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  pdf += `trailer\n<</Size ${names.length + 1}/Root @root ${trailer}>>\nstartxref\n${start}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(linked(pdf), 'latin1'));
}
const stream = (body, dict = '') => `<<${dict}/Length ${body.length}>>\nstream\n${body}\nendstream`;
const says = (text, x = 30, y = 150) => `BT /F1 12 Tf ${x} ${y} Td (${text}) Tj ET`;

/** Three pages that say ONE, SECRET and THREE, with whatever a check adds to them. */
const three = (more = {}, { root = '', one = '', two = '', last = '', shared = '', trailer = '', content = {}, draws = {} } = {}) =>
  build(
    {
      root: `<</Type/Catalog/Pages @tree ${root}>>`,
      tree: `<</Type/Pages/Kids[@page1 @page2 @page3]/Count 3/MediaBox[0 0 300 200]/Resources<</Font<</F1 @font>>${shared}>>>>`,
      font: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>',
      page1: `<</Type/Page/Parent @tree/Contents ${draws.one ?? '@text1'} ${one}>>`,
      text1: stream(content.one ?? says('ONE')),
      page2: `<</Type/Page/Parent @tree/Contents @text2 ${two}>>`,
      text2: stream(content.two ?? says('SECRET')),
      page3: `<</Type/Page/Parent @tree/Contents ${draws.last ?? '@text3'} ${last}>>`,
      text3: stream(content.last ?? says('THREE')),
      ...more,
    },
    trailer,
  );

/** Where in the file a text is — in any object, whether anything points at it or not. */
async function placesOf(bytes, text) {
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
  const found = [];
  const walk = (object, where) => {
    if (object instanceof PDFString || object instanceof PDFHexString) {
      if (object.decodeText().includes(text)) found.push(where);
    } else if (object instanceof PDFDict) {
      for (const [key, value] of object.entries()) {
        if (key.decodeText().includes(text)) found.push(`${where}${key} (the key)`);
        walk(value, where + key);
      }
    } else if (object instanceof PDFArray) {
      for (const value of object.asArray()) walk(value, where);
    } else if (object instanceof PDFRawStream) {
      walk(object.dict, where);
      let content = '';
      try {
        content = Buffer.from(decodePDFRawStream(object).decode()).toString('latin1');
      } catch {
        // One of the checks has a stream nothing can unpack.
      }
      if (content.includes(text)) found.push(`${where} (stream)`);
    }
  };
  for (const [ref, object] of doc.context.enumerateIndirectObjects()) walk(object, `${ref} `);
  return found;
}

/** References to what is not there: their numbers are free, and the next object written takes one. */
async function danglingIn(bytes) {
  const { context } = await PDFDocument.load(bytes, { updateMetadata: false });
  const out = new Set();
  const walk = (object) => {
    if (object instanceof PDFRef) {
      if (!context.lookup(object)) out.add(String(object));
    } else if (object instanceof PDFDict) object.values().forEach(walk);
    else if (object instanceof PDFArray) object.asArray().forEach(walk);
    else if (object instanceof PDFRawStream) walk(object.dict);
  };
  for (const [, object] of context.enumerateIndirectObjects()) walk(object);
  return [...out];
}

const pagesInTheFile = async (bytes) =>
  (await PDFDocument.load(bytes))
    .context.enumerateIndirectObjects()
    .filter(([, object]) => object instanceof PDFDict && object.lookup(PDFName.of('Type')) === PDFName.of('Page')).length;

const withoutTwo = removePage(base, 1);
const save = (source, plan = withoutTwo, redactions = []) => saveDocument(source, plan, [], 3, loadFont, redactions);
const extract = (source, positions, redactions = [], dropped = []) =>
  extractPages(source, base, positions, [], 3, loadFont, redactions, dropped);

/** Deletes page 2 each way there is, and says what is left of it. */
async function everyWay(name, source, also = () => true) {
  const ways = {
    deleted: await save(source),
    'deleted and the rest moved': await save(source, movePage(withoutTwo, 1, -1)),
    'the others extracted': await extract(source, [1, 3]),
  };
  const left = [];
  for (const [way, { bytes, lost }] of Object.entries(ways)) {
    for (const place of await placesOf(bytes, 'SECRET')) left.push(`${way}: ${place}`);
    for (const ref of await danglingIn(bytes)) left.push(`${way}: ${ref} is nowhere`);
    if ((await pagesInTheFile(bytes)) !== 2) left.push(`${way}: ${await pagesInTheFile(bytes)} page objects`);
    if (lost.length > 0) left.push(`${way}: ${lost.join(' ')}`);
    const order = way.includes('moved') ? ['THREE', 'ONE'] : ['ONE', 'THREE'];
    const said = (await PDFDocument.load(bytes)).getPages().map((page) => Buffer.from(contentsOf(page)).toString('latin1'));
    if (!order.every((word, i) => said[i]?.includes(word))) left.push(`${way}: the pages that stay are not as they were`);
    const trouble = also(await PDFDocument.load(bytes), way);
    if (trouble !== true) left.push(`${way}: ${trouble}`);
  }
  check(name, left.length === 0, left.slice(0, 4).join(' | '));
}

const at = (object, ...path) => path.reduce((o, key) => (typeof key === 'number' ? o?.lookup(key) : o?.lookup(PDFName.of(key))), object);
const annotsOf = (doc, i) => {
  const list = at(doc.getPage(i).node, 'Annots');
  return list?.asArray().filter((_, k) => list.lookup(k) instanceof PDFDict).length ?? 0;
};

await everyWay(
  'the content of a deleted page is not in the file, whoever points at it',
  three({}, { root: '/Strange @text2' }),
  (doc) => doc.getPages().every((page) => at(page.node, 'Parent') === at(doc.catalog, 'Pages')) || 'a page hangs in another tree',
);

await everyWay(
  'nor does a link to it bring it along',
  three(
    {
      link: '<</Type/Annot/Subtype/Link/Rect[20 140 100 165]/P @page1/Dest[@page2/Fit]>>',
      action: '<</Type/Annot/Subtype/Link/Rect[20 100 100 125]/P @page1/A<</S/GoTo/D[@page2/Fit]>>>>',
      named: '<</Type/Annot/Subtype/Link/Rect[20 60 100 85]/P @page1/Dest(to SECRET)>>',
      old: '<</Type/Annot/Subtype/Link/Rect[20 60 100 85]/P @page1/A<</S/GoTo/D/oldSECRET>>>>',
      // On the lists of both pages, and it says it is on the one that goes.
      web: '<</Type/Annot/Subtype/Link/Rect[20 20 100 45]/P @page2/A<</S/URI/URI(https://example.com)>>>>',
      inside: '<</Type/Annot/Subtype/Link/Rect[20 0 100 15]/P @page1/Dest(to three)>>',
      further: '<</Type/Annot/Subtype/Link/Rect[20 0 100 15]/P @page1/A<</S/GoTo/D[@page3/Fit]>>>>',
    },
    {
      one: '/Annots[@link @action @named @old @web @inside @further]',
      two: '/Annots[@web]',
      root: '/OpenAction[@page2/Fit]/Dests<</oldSECRET[@page2/Fit]/oldOne[@page1/Fit]>>/Names<</Dests<</Kids[<</Limits[(to SECRET)(to three)]/Names[(to SECRET)<</D[@page2/Fit]>>(to three)[@page3/Fit]]>>]>>>>',
    },
  ),
  (doc, way) => {
    const first = way.includes('moved') ? 1 : 0;
    if (annotsOf(doc, first) !== 3) return `${annotsOf(doc, first)} links left, not the one to the web and the two to page 3`;
    if (doc.catalog.has(PDFName.of('OpenAction'))) return 'it still opens on the deleted page';
    const names = at(doc.catalog, 'Names', 'Dests', 'Names');
    if (names?.size() !== 2 || at(names, 1).get(0) !== doc.getPage(1 - first).ref) return 'the name of page 3 does not lead to page 3';
    return at(doc.catalog, 'Dests')?.keys().length === 1 || 'the old names are not as they should be';
  },
);

{
  const marked = three(
    {
      outlines: '<</Type/Outlines/First @b1/Last @b5/Count 6>>',
      b1: '<</Title(One)/Parent @outlines/Next @b2/Dest[@page1/Fit]>>',
      b2: '<</Title(The SECRET)/Parent @outlines/Prev @b1/Next @b4/First @b21/Last @b22/Count 2/Dest[@page2/Fit]>>',
      b21: '<</Title(SECRET detail)/Parent @b2/Next @b22/A<</S/GoTo/D[@page2/Fit]>>>>',
      b22: '<</Title(Under it)/Parent @b2/Prev @b21/Dest[@page3/Fit]>>',
      b5: '<</Title(SECRET end)/Parent @outlines/Prev @b4/Dest[@page2/Fit]>>',
      b4: '<</Title(Three)/Parent @outlines/Prev @b2/Next @b5/Dest[@page3/Fit]/First @b41/Last @b41/Count -1>>',
      b41: '<</Title(Closed)/Parent @b4/Dest[@page3/Fit]>>',
    },
    { root: '/Outlines @outlines' },
  );
  const listing = (doc) => {
    const out = [];
    const root = at(doc.catalog, 'Outlines');
    let previous;
    for (let item = at(root, 'First'); item; item = at(item, 'Next')) {
      const sound = at(item, 'Parent') === root && at(item, 'Prev') === previous;
      out.push(at(item, 'Title').decodeText() + (sound ? '' : ' (badly tied)'));
      previous = item;
    }
    if (root && at(root, 'Last') !== previous) out.push('(a wrong last one)');
    return `${out.join(', ')}; ${at(root, 'Count')}`;
  };
  await everyWay('a bookmark goes with its page, and what was under it moves up', marked, (doc, way) => {
    if (way.includes('extracted')) return !doc.catalog.has(PDFName.of('Outlines')) || 'bookmarks in an extract';
    return listing(doc) === 'One, Under it, Three; 3' || listing(doc);
  });
  const moved = await save(marked, movePage(base, 2, -2));
  const doc = await PDFDocument.load(moved.bytes);
  check(
    'moving a page loses no bookmark, and each still leads to its page',
    moved.lost.length === 0 && at(doc.catalog, 'Outlines', 'Last', 'Prev', 'Dest').get(0) === doc.getPage(0).ref && /SECRET/.test(listing(doc)),
    listing(doc),
  );
}

await everyWay(
  'a field that stood only there goes with what was written in it',
  three(
    {
      form: '<</Fields[@group @both @single]/CO[@hidden @both]/XFA[(datasets)@xfa]/DR<</Font<</Helv @font>>>>>>',
      xfa: stream('<value>SECRET</value>'),
      group: '<</T(group)/Kids[@hidden @shown]>>',
      hidden: '<</T(name)/FT/Tx/V(SECRET name)/Parent @group/Kids[@w2]>>',
      w2: '<</Type/Annot/Subtype/Widget/Rect[0 0 9 9]/P @page2/Parent @hidden/AP<</N @looks>>>>',
      looks: stream('/Tx BMC (SECRET look) Tj EMC', '/Type/XObject/Subtype/Form/BBox[0 0 9 9]'),
      shown: '<</T(shown)/FT/Tx/V(stays)/Parent @group/Type/Annot/Subtype/Widget/Rect[0 0 9 9]/P @page1>>',
      both: '<</T(both)/FT/Tx/V(both)/Kids[@wb1 @wb2]>>',
      wb1: '<</Type/Annot/Subtype/Widget/Rect[0 0 9 9]/P @page1/Parent @both>>',
      wb2: '<</Type/Annot/Subtype/Widget/Rect[0 0 9 9]/P @page2/Parent @both/MK<</CA(SECRET)>>>>',
      // In the form, on no page's list, and it says which page it was on.
      single: '<</T(SECRET single)/FT/Tx/V(x)/Type/Annot/Subtype/Widget/Rect[0 0 9 9]/P @page2>>',
    },
    { root: '/AcroForm @form', one: '/Annots[@shown @wb1]', two: '/Annots[@w2 @wb2]' },
  ),
  (doc, way) => {
    const first = way.includes('moved') ? 1 : 0;
    if (annotsOf(doc, first) !== 2) return 'a field of page 1 is gone';
    const value = (i) => {
      const widget = at(doc.getPage(first).node, 'Annots', i);
      return (at(widget, 'V') ?? at(widget, 'Parent', 'V'))?.decodeText();
    };
    if (value(0) !== 'stays' || value(1) !== 'both') return `values ${value(0)}, ${value(1)}`;
    if (way.includes('extracted')) return !doc.catalog.has(PDFName.of('AcroForm')) || 'a form in an extract';
    const form = at(doc.catalog, 'AcroForm');
    if (form.has(PDFName.of('XFA'))) return 'the other copy of the form stays';
    if (at(form, 'DR', 'Font', 'Helv') === undefined) return 'the font of the form is gone';
    return (at(form, 'Fields').size() === 2 && at(form, 'Fields', 0, 'Kids').size() === 1 && at(form, 'CO').size() === 1) || 'the fields that stay are not as they were';
  },
);

await everyWay(
  'nor is it in the structure tree, where a reader takes the text from',
  three(
    {
      structure: '<</Type/StructTreeRoot/K @document/ParentTree<</Nums[0[@p1 @span]1[@p2 @span]2 @lnk]>>/IDTree<</Names[(SECRET id)@p2(one)@p1]>>>>',
      document: '<</S/Document/P @structure/T(All about SECRET)/K[@p1 @p2 @span @list @lnk @other @section]>>',
      other: '<</S/Sect/P @document/Alt(one more with SECRET)/K[@loose <</Type/MCR/Pg @page1/MCID 7>>]>>',
      loose: '<</S/P/P @other/K<</Type/MCR/Pg @page2/MCID 5>>>>',
      section: '<</S/Sect/P @document/Alt(a section with SECRET)/K[@half]>>',
      half: '<</S/P/P @section/K[<</Type/MCR/Pg @page1/MCID 6>><</Type/MCR/Pg @page2/MCID 6>>]>>',
      p1: '<</S/P/P @document/Pg @page1/ID(one)/Alt(stays)/K 0>>',
      p2: '<</S/P/P @document/Pg @page2/ID(SECRET id)/ActualText(SECRET)/K[0 @em]>>',
      em: '<</S/Em/P @p2/E(SECRET)/K 2>>',
      span: '<</S/P/P @document/Alt(ONE and SECRET)/K[<</Type/MCR/Pg @page1/MCID 1>><</Type/MCR/Pg @page2/MCID 1>>]>>',
      list: '<</S/L/P @document/Pg @page2/K[<</S/LI/Alt(SECRET item)>>]/Alt(SECRET list)>>',
      lnk: '<</S/Link/P @document/Pg @page1/Alt(go to SECRET)/K<</Type/OBJR/Obj @link>>>>',
      link: '<</Type/Annot/Subtype/Link/StructParent 2/Rect[20 140 100 165]/Dest[@page2/Fit]>>',
    },
    { root: '/StructTreeRoot @structure', one: '/StructParents 0/Annots[@link]', two: '/StructParents 1' },
  ),
  (doc, way) => {
    const root = at(doc.catalog, 'StructTreeRoot');
    if (way.includes('extracted')) return !root || 'the structure of the whole in an extract';
    const kids = at(root, 'K', 'K');
    if (kids?.size?.() !== 4) return `${kids?.size?.() ?? 'no'} elements left, not 4`;
    if (at(kids, 1, 'K', 'MCID')?.asNumber() !== 1) return 'content of the deleted page is still listed';
    if (at(kids, 0, 'Alt')?.decodeText() !== 'stays') return 'the text in place of page 1 is gone';
    return at(root, 'IDTree', 'Names').size() === 2 || 'the list of names is not as it should be';
  },
);

/* The way many programs write it: one list of pictures, given to every page. */
{
  const form = (body, dict = '') => stream(body, `/Type/XObject/Subtype/Form/BBox[0 0 300 200]${dict}`);
  const source = three(
    {
      pictures: '<</Im1 @logo/Im2 @scan/F1 @clash/Im#203 @spaced/Wrap @wrap/Inner @inner/Lone @lone>>',
      logo: form('0 0 1 rg % LOGO'),
      scan: form('% SECRET scan', '/Resources<</XObject<</Deep @deep>>>>'),
      deep: form('% SECRET deep'),
      clash: form('% SECRET under the name of a font'),
      spaced: form('% SPACED'),
      // Draws with what the page has, being given nothing of its own.
      wrap: form('/Inner Do'),
      inner: form('% INNER'),
      lone: form('% SECRET and never drawn'),
      states: '<</G1<</ca 1>>/G2<</SMask<</S/Alpha/G @mask>>>>>>',
      mask: form('% SECRET mask'),
      notes: '<</MC1<</ActualText(stays)>>/MC2<</ActualText(SECRET)>>>>',
      drawn: '<</T3 @letters>>',
      letters: '<</Type/Font/Subtype/Type3/CharProcs<</a @glyph>>/Encoding<</Differences[97/a]>>/FontMatrix[1 0 0 1 0 0]/FontBBox[0 0 1 1]>>',
      glyph: stream('1 0 d0 % SECRET letter'),
    },
    {
      shared: '/XObject @pictures/ExtGState @states/Properties @notes',
      content: {
        one: `${says('ONE')} /Im1 % the one at the top\n Do /Im#203 Do /G1 gs /Span /MC1 BDC EMC`,
        two: `${says('SECRET')} /Im2 Do /F1 Do /G2 gs /Span /MC2 BDC EMC`,
        last: `${says('THREE')} /Wrap Do`,
      },
    },
  );
  await everyWay('nor are the pictures it shared a list with', source, (doc, way) => {
    const first = way.includes('moved') ? 1 : 0;
    const kept = ['Im1', 'Im 3', 'Wrap', 'Inner'].filter((key) => at(doc.getPage(first).node, 'Resources', 'XObject')?.has(PDFName.of(key)));
    if (kept.length !== 4) return `of the pictures that are drawn only ${kept.join(', ')} are left`;
    return at(doc.getPage(first).node, 'Resources', 'Properties', 'MC1', 'ActualText')?.decodeText() === 'stays' || 'the text in place of page 1 is gone';
  });

  // Nothing can say what a page that cannot be read draws: it keeps everything, and that is said.
  const unreadable = three(
    { pictures: '<</Im2 @scan>>', scan: form('% SECRET scan'), broken: stream('zzzz', '/Filter/FlateDecode') },
    { shared: '/XObject @pictures', draws: { last: '@broken' }, content: { two: '/Im2 Do' } },
  );
  const { lost, bytes } = await save(unreadable);
  check(
    'where a page that stays cannot be read its pictures stay, and that is said',
    (await placesOf(bytes, 'SECRET')).length === 1 && lost.length === 1 && lost[0].includes('may still be in the file'),
    lost.join(' | ') || 'nothing said',
  );
}

await everyWay(
  'nor is what the program that made it kept for itself',
  three(
    { own: '<</Maker<</Private(all pages, SECRET too)>>>>', set: '<</S/SPS/O[@text2]/T(SECRET title)>>' },
    { root: '/PieceInfo @own/SpiderInfo<</C(SECRET)>>/Names<</IDS<</Names[(x)@set]>>/URLS<</Names[(http://SECRET)@set]>>>>', one: '/PieceInfo @own' },
  ),
);

{
  // The two have one stream between them. Deleted from the first, the text stayed for the second.
  const shared = three({}, { draws: { one: '@text2' } });
  const area = [{ id: 'a', page: 1, rect: { x: 20, y: 140, width: 270, height: 25 } }];
  const { bytes } = await save(shared, withoutTwo, area);
  check('text deleted from one page is not kept for a deleted one that drew it too', (await placesOf(bytes, 'SECRET')).length === 0);
}

{
  // The area was marked on page 3, which is first now, and on page 2, which is gone.
  const area = (page) => ({ id: `a${page}`, page, rect: { x: 20, y: 140, width: 270, height: 25 } });
  const { bytes } = await save(three(), movePage(withoutTwo, 1, -1), [area(3), area(2)]);
  const left = [];
  for (const word of ['ONE', 'SECRET', 'THREE']) if ((await placesOf(bytes, word)).length > 0) left.push(word);
  check('an area goes with its page when that is moved', left.join() === 'ONE', left.join(', '));
}

{
  const source = three({ link: '<</Type/Annot/Subtype/Link/Rect[0 0 9 9]/Dest[2/Fit]>>' }, { one: '/Annots[@link]' });
  const doc = await PDFDocument.load((await save(source, movePage(base, 2, -2))).bytes);
  check('a link to a page by its position leads to the same page after a move', at(doc.getPage(1).node, 'Annots', 0, 'Dest').get(0) === doc.getPage(0).ref);
}

{
  // A number that is free is taken by the next object: what led to the page would lead to that.
  const source = three(
    { button: '<</Type/Annot/Subtype/Screen/Rect[0 0 9 9]/AA<</E<</S/GoTo/D[@page2/Fit]>>>>>>' },
    { one: '/Annots[@button]' },
  );
  const note = { id: 'n', kind: 'highlight', page: 1, color: [1, 1, 0], createdAt: 0, quads: [{ x: 30, y: 100, width: 120, height: 20 }] };
  const { bytes } = await saveDocument(source, withoutTwo, [note], 3, loadFont);
  const doc = await PDFDocument.load(bytes);
  const target = at(doc.getPage(0).node, 'Annots', 0, 'AA', 'E', 'D').get(0);
  check('what led to a deleted page leads nowhere, and not to the next thing written', target === PDFNull, String(target));
}

{
  let said = '';
  await saveDocument(SOURCE, removePage(identityPlan(2), 1), [], 2).catch((error) => (said = error.message));
  check('pages counted differently than on screen are not deleted by number', said.includes('told apart'), said);
}

{
  // Reached through something nothing here can take apart.
  const source = three({ strange: '<</Broken abc/V(SECRET)>>' }, { root: '/AcroForm @strange' });
  const { lost } = await save(source);
  check('what cannot be made out may hold something of the page, and that is said', lost.length === 1 && lost[0].includes('may still be'), lost.join(' | ') || 'nothing said');
}

/*
 * What the independent review found still there, or gone that should have stayed.
 */
const picture = (body, dict = '') => stream(body, `/Type/XObject/Subtype/Form/BBox[0 0 300 200]${dict}`);

await everyWay(
  'nor does anything else that speaks of the whole document keep it',
  three(
    {
      threads: '<</I<</Title(SECRET article)>>/F @bead>>',
      bead: '<</T @threads/N @bead/V @bead/P @page2/R[0 0 9 9]>>',
      signature: '<</Type/Sig/Name(SECRET signer)>>',
      parts: '<</Type/DPartRoot/DPartRootNode<</DPM<</Who(SECRET)>>>>>>',
      about: stream('<x:xmpmeta><xmp:Thumbnails>SECRET</xmp:Thumbnails></x:xmpmeta>', '/Type/Metadata/Subtype/XML'),
      outlines: '<</Type/Outlines/First @counted/Last @further/Count 3>>',
      counted: '<</Title(SECRET by position)/Parent @outlines/Next @third/Dest[1/Fit]>>',
      third: '<</Title(Three)/Parent @outlines/Prev @counted/Next @further/Dest[2/Fit]>>',
      further: '<</Title(SECRET and more)/Parent @outlines/Prev @third/A<</S/GoTo/D[@page2/Fit]/Next<</S/URI/URI(https://example.com)>>>>>>',
      ours: '<</Type/OCG/Name(SECRET layer)>>',
      stays: '<</Type/OCG/Name(stays)>>',
      unused: '<</Type/OCG/Name(declared)>>',
      article: '<</Type/Annot/Subtype/Link/Rect[0 0 9 9]/A<</S/Thread/D @threads>>>>',
      turns: '<</Type/Annot/Subtype/Link/Rect[0 0 9 9]/A<</S/SetOCGState/State[/Toggle @ours]>>>>',
    },
    {
      one: '/Annots[@article @turns]',
      root:
        '/Threads[@threads<</I<</Title(SECRET written in)>>>>]/Perms<</DocMDP @signature>>/DSS<</Certs[(SECRET certificate)]>>/DPartRoot @parts/Metadata @about/Outlines @outlines' +
        '/Names<</Pages<</Names[(SECRET page)@page2]>>/Renditions<</Names[(x)<</N(SECRET video)>>]>>>>/PageLabels<</Nums[0<</S/r>>1<</P(SECRET-)>>2<</S/D/St 50>>]>>' +
        '/OCProperties<</OCGs[@ours @stays @unused]/D<</Order[@stays[(SECRET group)@ours]]/OFF[@ours]/ON[@stays]>>>>',
      shared: '/Properties<</L1 @stays/L2 @ours>>',
      content: { one: `/OC /L1 BDC ${says('ONE')} EMC`, two: `/OC /L2 BDC ${says('SECRET')} EMC` },
    },
  ),
  (doc, way) => {
    const layers = at(doc.catalog, 'OCProperties');
    if (at(layers, 'OCGs').size() !== 2 || at(layers, 'D', 'OFF').size() !== 0) return 'the layers that stay are not as they were';
    if (way.includes('extracted')) return true;
    const third = at(doc.catalog, 'Outlines', 'First');
    const place = way.includes('moved') ? 0 : 1;
    if (at(third, 'Dest').get(0) !== doc.getPage(place).ref) return 'the bookmark by position leads somewhere else';
    const labels = at(doc.catalog, 'PageLabels', 'Nums');
    const said = [1, 3].map((i) => `${at(labels, i, 'S')}${at(labels, i, 'St')}`).join();
    return said === (way.includes('moved') ? '/D50,/r1' : '/r1,/D50') || `pages called ${said}`;
  },
);

await everyWay(
  'nor does a list the form has in common with the pages, or the form written once more',
  three(
    { pictures: '<</Im1 @logo/Im2 @scan>>', logo: picture('% LOGO'), scan: picture('% SECRET'), xfa: stream('<text>SECRET</text>') },
    {
      root: '/AcroForm<</Fields[]/XFA @xfa/DR<</XObject @pictures>>>>',
      shared: '/XObject @pictures',
      content: { one: `${says('ONE')} /Im1 Do`, two: '/Im2 Do' },
    },
  ),
  (doc, way) => at(doc.getPage(way.includes('moved') ? 1 : 0).node, 'Resources', 'XObject', 'Im1') !== undefined || 'the picture of page 1 is gone',
);

await everyWay(
  'nor an element of the structure that hangs in no tree, or says no page',
  three(
    {
      structure: '<</Type/StructTreeRoot/K @document/ParentTree<</Kids[<</Limits[0 1]/Nums[0[@p1]1[@loose]]>>]>>>>',
      document: '<</S/Document/P @structure/K[@p1 @figure @both]>>',
      p1: '<</S/P/P @document/Pg @page1/K 0>>',
      loose: '<</S/P/P @over/ActualText(SECRET)/K 0>>',
      over: '<</S/Sect/Alt(SECRET section)>>',
      figure: '<</S/Figure/P @document/Alt(SECRET picture)/K<</Type/OBJR/Obj @scan>>>>',
      scan: picture('% SECRET'),
      both: '<</S/P/P @document/Phoneme(SECRET)/A[<</O/UserProperties/P[<</N(x)/V(SECRET)>>]>>]/K[<</Type/MCR/Pg @page1/MCID 1>><</Type/MCR/Pg @page2/MCID 1>>]>>',
    },
    { root: '/StructTreeRoot @structure', one: '/StructParents 0', two: '/StructParents 1/Resources<</XObject<</Im @scan>>/Font<</F1 @font>>>>', content: { two: `${says('SECRET')} /Im Do` } },
  ),
);

/* A subset of a font has the letters that were written in it, and a table that says
   which: of one name in a font of its own, the name. */
{
  const own = (says) => ({
    type: `<</Subtype/TrueType/BaseFont/AAAAAA+Own/ToUnicode @${says}>>`,
    [says]: stream(`beginbfchar <01> <0053> endbfchar % ${says}`),
  });
  const { type: theirs, SECRETtable } = own('SECRETtable');
  await everyWay(
    'nor does the font it alone was written in',
    three(
      {
        theirs,
        SECRETtable,
        both: '<</Type/Font/Subtype/Type1/BaseFont/Courier>>',
        fields: '<</Type/Font/Subtype/Type1/BaseFont/Times-Roman>>',
        mesh: stream('SECRET', '/ShadingType 4'),
        tile: '<</PatternType 2/Shading<</ShadingType 2/Function<</N(SECRET)>>>>>>',
        placed: '<</Metadata @placedfrom>>',
        placedfrom: stream('SECRET.indd'),
        fonts: '<</F1 @font/F2 @theirs/F3 @both/F4 @fields>>',
      },
      {
        root: '/AcroForm<</Fields[]/DA(/TiRo 9 Tf)/DR<</Font<</TiRo @fields>>>>>>',
        shared: '/Shading<</S @mesh>>/Pattern<</P @tile>>/Properties<</M @placed>>',
        one: '/Resources<</Font @fonts/Shading<</S @mesh>>/Pattern<</P @tile>>/Properties<</M @placed>>>>',
        two: '/Resources<</Font @fonts/Shading<</S @mesh>>/Pattern<</P @tile>>/Properties<</M @placed>>>>',
        content: {
          one: `${says('ONE')} BT /F3 9 Tf (x) Tj ET`,
          two: `BT /F2 9 Tf 1 1 Td (SECRET) Tj /F3 9 Tf (x) Tj /F4 9 Tf (x) Tj ET /S sh /Pattern cs /P scn 0 0 9 9 re f /X /M BDC EMC`,
        },
      },
    ),
    (doc, way) => {
      const fonts = at(doc.getPage(way.includes('moved') ? 1 : 0).node, 'Resources', 'Font');
      if (!at(fonts, 'F1') || !at(fonts, 'F3') || at(fonts, 'F2')) return `fonts left: ${fonts?.keys().join()}`;
      return way.includes('extracted') || at(doc.catalog, 'AcroForm', 'DR', 'Font', 'TiRo') !== undefined || 'the font of the fields is gone';
    },
  );
}

/* LibreOffice gives the form, and each field, the list of fonts the pages have. A field
   is written in the one it names; a composite font is nothing without what is under it. */
{
  const field = (key, more = '') => `<</Type/Annot/Subtype/Widget/FT/Tx/T(${key})/V(x)/DA(0 g /${key} 9 Tf)/Rect[0 0 9 9]${more}>>`;
  await everyWay(
    'the form keeps the fonts its fields are written in, and no others of the list',
    three(
      {
        fonts:
          '<</F1 @font/F2 @theirs/Plain @plain/Wide @wide/In<</Type/Font/Subtype/Type1/BaseFont/Courier>>' +
          '/Out<</Type/Font/Subtype/Type1/BaseFont/SECRETout>>>>',
        theirs: '<</Type/Font/Subtype/TrueType/BaseFont/AAAAAA+Own/ToUnicode @table>>',
        table: stream('SECRET'),
        plain: '<</Type/Font/Subtype/Type1/BaseFont/Times-Roman>>',
        wide: '<</Type/Font/Subtype/Type0/BaseFont/Wide/Encoding/Identity-H/DescendantFonts[@under]>>',
        under: '<</Type/Font/Subtype/CIDFontType2/BaseFont/Wide/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>>>',
        inPlain: field('Plain', '/DR<</Font @fonts>>'),
        inWide: field('Wide', '/DR<</Font @fonts>>'),
        inIn: field('In', '/DR<</Font @fonts>>/AP<</N @look>>'),
        look: picture('n'),
        inLook: field('Look', '/AP<</N @styled>>'),
        styled: picture('n', '/Resources<</Font<</Look @narrow>>>>'),
        narrow: '<</Type/Font/Subtype/Type1/BaseFont/Courier-Bold>>',
      },
      {
        root: '/AcroForm<</Fields[@inPlain @inWide @inIn @inLook]/DR<</Font @fonts>>>>',
        one: '/Annots[@inPlain @inWide @inIn @inLook]/Resources<</Font @fonts>>',
        two: '/Resources<</Font<</F1 @font/F2 @theirs/Plain @plain/Wide @wide/Look @narrow>>>>',
        content: { two: 'BT /F2 9 Tf (SECRET) Tj /Wide 9 Tf (x) Tj /Plain 9 Tf (x) Tj /Look 9 Tf (x) Tj ET' },
      },
    ),
    (doc, way) => {
      const fonts = at(doc.getPage(way.includes('moved') ? 1 : 0).node, 'Resources', 'Font');
      const there = ['F1', 'Plain', 'Wide', 'In', 'F2', 'Out'].filter((key) => at(fonts, key)).join();
      if (there !== 'F1,Plain,Wide,In') return `fonts left: ${there}`;
      const styled = at(doc.getPage(way.includes('moved') ? 1 : 0).node, 'Annots', 3, 'AP', 'N').dict;
      if (!at(styled, 'Resources', 'Font', 'Look')) return 'the font of the look a field came with is gone';
      return at(fonts, 'Wide', 'DescendantFonts', 0) instanceof PDFDict || 'the composite font is hollow';
    },
  );
}

/* The name of a state of a check box is whatever the maker of the form says is sent. */
await everyWay(
  'a check box keeps the look of a state, whatever the state is called',
  three(
    {
      box: '<</Type/Annot/Subtype/Widget/FT/Btn/T(a)/AS/DR/Rect[0 0 9 9]/AP<</N<</DR @checked/PieceInfo @checked/Off @off>>>>>>',
      other: '<</Type/Annot/Subtype/Widget/FT/Btn/T(b)/AS/DR/Rect[0 0 9 9]/AP<</N<</DR @checked>>>>>>',
      checked: picture('% CHECKED'),
      off: picture('n'),
    },
    { root: '/AcroForm<</Fields[@box @other]>>', one: '/Annots[@box]', two: '/Annots[@other]' },
  ),
  (doc, way) => at(doc.getPage(way.includes('moved') ? 1 : 0).node, 'Annots', 0, 'AP', 'N', 'DR') !== undefined || 'the box is empty',
);

/* A signature points at the whole document or at its form, and that was then taken for
   something of the page it is on. Every bank statement is signed. */
for (const [which, where] of [['a deleted page', 'two'], ['a page that stays', 'one']]) for (const data of ['root', 'form', 'earlier']) {
  await everyWay(
    `a signature on ${which} takes the document neither away nor along (${data})`,
    three(
      {
        form: '<</Fields[@field]/Metadata @about/DR<</XObject @pictures>>>>',
        earlier: '<</Type/Catalog/AcroForm @form/Metadata @about/Outlines<</First @before>>>>',
        before: '<</Title(SECRET before)>>',
        pictures: '<</Im1 @logo/Im2 @scan>>',
        logo: picture('% LOGO'),
        scan: picture('% SECRET'),
        about: stream('<x:xmpmeta/>', '/Type/Metadata/Subtype/XML'),
        field: '<</Type/Annot/Subtype/Widget/FT/Sig/T(signed)/Rect[0 0 9 9]/V @signature>>',
        signature: `<</Type/Sig/Filter/Adobe.PPKLite/Reference[<</Type/SigRef/TransformMethod/DocMDP/Data @${data}>>]>>`,
      },
      {
        root: '/Metadata @about/AcroForm @form',
        shared: '/XObject @pictures',
        [where]: '/Annots[@field]',
        content: { one: `${says('ONE')} /Im1 Do`, two: `${says('SECRET')} /Im2 Do` },
      },
    ),
    (doc, way) =>
      way.includes('extracted') ||
      (at(doc.catalog, 'Metadata') !== undefined && at(doc.catalog, 'AcroForm', 'DR') !== undefined) ||
      'what the document says of itself is gone, or its form',
  );
}

/* A link can lead to an element of the structure, and from any of them all the others
   are reached: those of the pages that stay as well. */
for (const [which, where] of [['a deleted page', 'two'], ['a page that stays', 'one']]) {
  await everyWay(
    `a link from ${which} into the structure takes nothing along, and keeps nothing`,
    three(
      {
        structure: '<</Type/StructTreeRoot/K @document>>',
        document: '<</S/Document/P @structure/K[@p1 @p2]>>',
        p1: '<</S/Figure/P @document/Pg @page1/Alt(stays)/K 0>>',
        p2: '<</S/Figure/P @document/Pg @page2/Alt(SECRET)/K 0>>',
        link: '<</Type/Annot/Subtype/Link/Rect[0 0 9 9]/A<</S/GoTo/SD[@p1/Fit]/D[@page1/Fit]>>>>',
      },
      { root: '/StructTreeRoot @structure', [where]: '/Annots[@link]' },
    ),
    (doc, way) => way.includes('extracted') || at(doc.catalog, 'StructTreeRoot', 'K', 'K', 'Alt')?.decodeText() === 'stays' || 'the text in place of page 1 is gone',
  );
}

/* Pages taken over from another document bring its fields and not its form. */
for (const [how, root] of [['no form', ''], ['a form that lists none', '/AcroForm<</Fields[]>>']]) {
  await everyWay(
    `nor a field when there is ${how} to find it by`,
    three(
      {
        whole: '<</T(whole)/Kids[@first @second @alone]>>',
        first: '<</T(first)/FT/Tx/V(stays)/Parent @whole/Kids[@w1]>>',
        second: '<</T(second)/FT/Tx/V(SECRET)/Parent @whole/Kids[@w2]>>',
        w1: '<</Type/Annot/Subtype/Widget/Rect[0 0 9 9]/Parent @first/A<</S/ResetForm/Fields[@second]>>>>',
        w2: '<</Type/Annot/Subtype/Widget/Rect[0 0 9 9]/Parent @second>>',
        // On page 2, and what is above it does not know of it.
        w4: '<</Type/Annot/Subtype/Widget/Rect[0 0 9 9]/Parent @alone>>',
        alone: '<</T(alone)/FT/Tx/V(SECRET)/Parent @whole>>',
        // Its parent does not know of it, and it is the only one to have the value.
        stray: '<</Type/Annot/Subtype/Widget/Rect[0 0 9 9]/Parent @quiet>>',
        quiet: '<</T(quiet)/FT/Tx/V(quiet)/Kids[@w3]>>',
        w3: '<</Type/Annot/Subtype/Widget/Rect[0 0 9 9]/Parent @quiet>>',
      },
      { root, one: '/Annots[@w1 @stray]', two: '/Annots[@w2 @w3 @w4]' },
    ),
    (doc, way) => {
      const annots = at(doc.getPage(way.includes('moved') ? 1 : 0).node, 'Annots');
      const values = [0, 1].map((i) => (at(annots, i, 'V') ?? at(annots, i, 'Parent', 'V'))?.decodeText());
      return values.join() === 'stays,quiet' || `the fields that stay say ${values.join()}`;
    },
  );
}

/* In doubt a thing is drawn: each of these some reader draws, and it was taken away. */
{
  const still = (file) => (doc, way) =>
    file.every((key) => at(doc.getPage(way.includes('moved') ? 1 : 0).node, 'Resources', 'XObject')?.has(PDFName.of(key))) || 'a picture of page 1 is gone';
  const lists = (keys) => `/XObject<<${keys.map(([key, object]) => `/${key} @${object}`).join('')}>>`;
  for (const [what, more, one, list, keys] of [
    ['a name with a # that is meant', {}, '/Im#2310 Do', [['Im#2310', 'kept']], ['Im#2310']],
    ['a form with resources of its own and not this one', { form: picture('/Inner Do /Scan Do', '/Resources<</XObject<</Scan @other>>>>'), other: picture('% OTHER') }, '/Form Do', [['Form', 'form'], ['Inner', 'kept']], ['Form', 'Inner']],
    ['a form in a form, drawn with what the page has', { form: picture('/Next Do', '/Resources<</XObject<</Next @next>>>>'), next: picture('/Inner Do') }, '/Form Do', [['Form', 'form'], ['Inner', 'kept']], ['Inner']],
  ]) {
    await everyWay(
      `${what} is drawn`,
      three(
        { kept: picture('% KEPT'), scan: picture('% SECRET'), ...more },
        { shared: lists([...list, ['Scan', 'scan']]), content: { one: `${says('ONE')} ${one}`, two: '/Scan Do' } },
      ),
      still(keys),
    );
  }
  await everyWay(
    'so is what an annotation looks like, with the pictures of its page',
    three(
      {
        kept: picture('% KEPT'),
        scan: picture('% SECRET'),
        stamp: '<</Type/Annot/Subtype/Stamp/Rect[0 0 9 9]/AP<</N<</On @look>>>>/AS/On>>',
        look: picture('/Kept Do'),
      },
      { one: '/Annots[@stamp]', shared: lists([['Kept', 'kept'], ['Scan', 'scan']]), content: { two: '/Scan Do' } },
    ),
    still(['Kept']),
  );

  await everyWay(
    'what is called for behind a long comment, or many, is drawn',
    three(
      { kept: picture('% KEPT'), more: picture('% MORE'), scan: picture('% SECRET') },
      {
        shared: lists([['Kept', 'kept'], ['More', 'more'], ['Scan', 'scan']]),
        content: { one: `${says('ONE')} /Kept %${'x'.repeat(3000)}\n Do /More ${'%x\n'.repeat(9)} Do`, two: '/Scan Do' },
      },
    ),
    still(['Kept', 'More']),
  );
  await everyWay(
    'a picture only the program that made it points at is not',
    three(
      { scan: picture('% SECRET'), own: '<</Maker<</Private @scan>>>>' },
      { one: '/PieceInfo @own', shared: lists([['Scan', 'scan']]), content: { two: '/Scan Do' } },
    ),
  );
  await everyWay(
    'nor is one it points at from a picture that stays',
    three(
      { scan: picture('% SECRET'), kept: picture('% KEPT', '/PieceInfo<</Maker<</Private @scan>>>>') },
      { shared: lists([['Kept', 'kept'], ['Scan', 'scan']]), content: { one: `${says('ONE')} /Kept Do`, two: '/Scan Do' } },
    ),
    still(['Kept']),
  );

  // An action that plays something has the keys of an element of the structure.
  const playing = three(
    {
      screen: '<</Type/Annot/Subtype/Screen/Rect[0 0 9 9]/A<</S/Rendition/OP 0/R @plays/AN @screen>>>>',
      plays: '<</S/MR/N(clip)/C<</S/MCD/D @film>>/P<</MH<</C true>>>>>>',
      film: stream('KEPT'),
    },
    { one: '/Annots[@screen]' },
  );
  check('a page taken out keeps its video', (await placesOf((await extract(playing, [1])).bytes, 'KEPT')).length === 1);

  /* Earlier versions of this program left a deleted page in the file. Of one of those
     every page was extracted, and the pictures all of them had in common went. */
  const stray = three(
    { kept: picture('% KEPT'), old: '<</Type/Page/Contents @text2/Resources<</XObject<</Kept @kept>>>>>>' },
    { shared: lists([['Kept', 'kept']]), content: { one: `${says('ONE')} /Kept Do` } },
  );
  check('all the pages of a file with one more in it keep their pictures', (await placesOf((await extract(stray, [1, 2, 3])).bytes, 'KEPT')).length === 1);

  // Not to be made out by pdf-lib, and by pdf.js without trouble.
  const strange = three(
    { kept: picture('% KEPT'), odd: '<</XObject<</Kept @kept>>/Broken abc>>' },
    { one: '/Resources @odd', shared: lists([['Kept', 'kept']]), content: { one: `${says('ONE')} /Kept Do`, two: '/Kept Do' } },
  );
  const strangely = await save(strange);
  check('so does a page whose list cannot be made out', (await placesOf(strangely.bytes, 'KEPT')).length === 1 && strangely.lost.length === 1);

  // Undone by a predictor it says something else than what is read here.
  const predicted = three(
    { kept: picture('% KEPT'), scan: picture('% SECRET'), odd: stream('/Kept Do', '/DecodeParms<</Predictor 12>>') },
    { shared: lists([['Kept', 'kept'], ['Scan', 'scan']]), draws: { last: '@odd' }, content: { two: '/Scan Do' } },
  );
  const { lost, bytes } = await save(predicted);
  check('a page that only seems to be readable keeps its pictures', (await placesOf(bytes, 'KEPT')).length === 1 && lost.length === 1, lost.join(' | ') || 'nothing said');
}

{
  /* Encrypted, a text can be read only in the object it was written in. Nothing here
     is really encrypted: what is checked is that none of them was moved. */
  const source = three(
    {
      encryption: '<</Filter/Standard/V 1/R 2/O(x)/U(x)/P -4>>',
      leaf: '<</Limits[(a)(b)]/Names[(a)[@page2/Fit](b)[@page3/Fit]]>>',
      whole: '<</T(whole)/FT/Tx/V(value)/Kids[@w1]>>',
      w1: '<</Type/Annot/Subtype/Widget/Rect[0 0 9 9]/Parent @whole>>',
    },
    { root: '/Names<</Dests<</Kids[@leaf]>>>>', one: '/Annots[@w1]', two: '/Resources<<>>', trailer: '/Encrypt @encryption' },
  );
  const { bytes, lost } = await extract(source, [1, 3]);
  const doc = await PDFDocument.load(bytes, { ignoreEncryption: true });
  const leaf = at(doc.catalog, 'Names', 'Dests', 'Kids', 0);
  const widget = at(doc.getPage(0).node, 'Annots', 0);
  check(
    'in an encrypted document no text is moved, and what is left is said',
    at(leaf, 'Names')?.size() === 4 && !widget.has(PDFName.of('V')) && at(widget, 'Parent', 'V') !== undefined && lost.length === 1,
    lost.join(' | ') || 'nothing said',
  );
}

{
  const attached = three({ file: '<</Type/Filespec/F(a.odt)>>' }, { root: '/Names<</EmbeddedFiles<</Names[(a)@file]>>>>' });
  const area = [{ id: 'a', page: 1, rect: { x: 20, y: 140, width: 270, height: 25 } }];
  const said = [await save(attached), await save(attached, base, area), await save(attached, withoutTwo, area)].map(({ lost }) => lost.filter((l) => l.includes('attached')).length);
  const quiet = [await save(attached, rotatePage(base, 0, 90)), await save(attached, base), await extract(attached, [1])].map(({ lost }) => lost.length);
  check('that the attached files stay is said once, and only where something was taken out', said.join() === '1,1,1' && quiet.join() === '0,0,0', `${said} and ${quiet}`);
}

{
  /* Every page with resources of its own, one list for all, and in it forms that
     each draw all the others. Looked up pair by pair this took a minute. */
  const n = 400;
  const many = { root: '<</Type/Catalog/Pages @tree>>', tree: `<</Type/Pages/Count ${n}/MediaBox[0 0 9 9]/Kids[${Array.from({ length: n }, (_, i) => `@p${i}`).join(' ')}]>>` };
  many.list = `<<${Array.from({ length: n }, (_, i) => `/X${i} @x${i}`).join('')}>>`;
  many.text = stream('/X0 Do');
  for (let i = 0; i < n; i++) many[`p${i}`] = '<</Type/Page/Parent @tree/Contents @text/Resources<</XObject @list>>>>';
  for (let i = 0; i < n; i++) many[`x${i}`] = picture(Array.from({ length: n }, (_, k) => `/X${k} Do`).join(' '));
  const source = build(many);
  const began = performance.now();
  const { bytes } = await saveDocument(source, removePage(identityPlan(n), 1), [], n, loadFont);
  const took = performance.now() - began;
  const heavy = { root: '<</Type/Catalog/Pages @tree>>', tree: '<</Type/Pages/Count 2/MediaBox[0 0 9 9]/Kids[@p0 @p1]>>', text: stream('/X0 Do') };
  heavy.resources = `<</XObject @list ${Array.from({ length: 40_000 }, (_, i) => `/Q${i} 1`).join(' ')}>>`;
  heavy.list = `<<${Array.from({ length: 4000 }, (_, i) => `/X${i} @x${i}`).join('')}>>`;
  for (const p of ['p0', 'p1']) heavy[p] = '<</Type/Page/Parent @tree/Contents @text/Resources @resources>>';
  for (let i = 0; i < 4000; i++) heavy[`x${i}`] = picture(`/X${(i + 1) % 4000} Do`);
  const heavily = await saveDocument(build(heavy), removePage(identityPlan(2), 1), [], 2, loadFont);
  check('nor does one made to take all the memory', (await PDFDocument.load(heavily.bytes)).getPageCount() === 1);
  check('a file made to take for ever does not', (await PDFDocument.load(bytes)).getPageCount() === n - 1 && took < 20_000, `${Math.round(took)} ms`);
}

/* ── a part of the document as a file of its own ─────────────────────── */

{
  const area = [{ id: 'a', page: 2, rect: { x: 20, y: 140, width: 270, height: 25 }, applied: true }];
  const { bytes } = await extract(three(), [2], area);
  check('text deleted from a page is not in the extract of it', (await placesOf(bytes, 'SECRET')).length === 0);

  const comment = three(
    { note: '<</Type/Annot/Subtype/Text/Rect[0 0 9 9]/Contents(SECRET note)>>' },
    { one: '/Annots[@note]' },
  );
  const id = /(\d+) 0 obj\n<<\/Type\/Annot/.exec(Buffer.from(comment).toString('latin1'))[1];
  const clean = await extract(comment, [1], [], [`${id}R`]);
  check('nor is a comment that was deleted', (await placesOf(clean.bytes, 'SECRET')).length === 0);

  const boxed = three(
    { stamp: '<</Type/Annot/Subtype/Stamp/Rect[20 140 290 165]>>' },
    { two: '/Annots[@stamp]' },
  );
  let said = '';
  await extract(boxed, [2], area).catch((error) => (said = error.message));
  check('where the text cannot be removed no file is made', said.includes('Page 2 was left untouched'), said || 'a file was made');
  said = '';
  await extract(boxed, [1], area).catch((error) => (said = error.message));
  check('a page that is not extracted stands in nobody’s way', said === '', said);

  const whole = three(
    { info: '<</Title(Title)/Author(SECRET author)>>', file: '<</Type/Filespec/F(SECRET.txt)>>', script: '<</S/JavaScript/JS(SECRET)>>' },
    { root: '/Lang(hr)/Names<</EmbeddedFiles<</Names[(a)@file]>>/JavaScript<</Names[(a)@script]>>>>', trailer: '/Info @info' },
  );
  // In the form under the same name as one that stays, and on no page at all.
  const hidden = three(
    {
      group: '<</T(group)/Kids[@shown @hidden]>>',
      shown: '<</T(shown)/FT/Tx/V(stays)/Parent @group/Type/Annot/Subtype/Widget/Rect[0 0 9 9]>>',
      hidden: '<</T(hidden)/FT/Tx/V(SECRET)/Parent @group>>',
    },
    { root: '/AcroForm<</Fields[@group]>>', one: '/Annots[@shown]' },
  );
  check('nor the fields that are on no page', (await placesOf((await extract(hidden, [1])).bytes, 'SECRET')).length === 0);

  const alone = await extract(whole, [1, 3]);
  const doc = await PDFDocument.load(alone.bytes);
  check(
    'an extract has the title and not the attachments, the scripts and the author',
    doc.getTitle() === 'Title' && at(doc.catalog, 'Lang')?.decodeText() === 'hr' && (await placesOf(alone.bytes, 'SECRET')).length === 0,
    (await placesOf(alone.bytes, 'SECRET')).join(', '),
  );
}

/* ── outcome ─────────────────────────────────────────────────────────── */

const failed = checks.filter((c) => !c.passed);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
process.exit(failed.length === 0 ? 0 : 1);
