/**
 * The links of a spreadsheet are seen, and lead somewhere.
 *
 * A sheet keeps its links apart from its cells: a list at the end says which cells
 * are links, and the addresses are in a part of their own. A reader that stops at
 * the cells shows a list of parts and the shops they are bought at as plain words,
 * which is how it was reported.
 *
 * The workbook below holds every kind that matters and is clicked with a real
 * mouse. `window.open`, which is how the browser build opens a link, is replaced
 * by a list, so nothing leaves the machine.
 *
 *   node tools/verify-sheet-links.mjs [--url http://localhost:5273]
 */

import { chromium } from 'playwright';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';

import { makeOdsOf, makeXls, xlsRecords } from './fixtures.mjs';

const args = process.argv.slice(2);
const url = args.includes('--url') ? args[args.indexOf('--url') + 1] : 'http://localhost:5273';

const checks = [];
function check(name, passed, detail = '') {
  checks.push({ name, passed, detail });
  console.log(`[${passed ? '  ok  ' : ' FAIL '}] ${name}${detail ? `  — ${detail}` : ''}`);
}

const SHEET = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PKG = 'http://schemas.openxmlformats.org/package/2006/relationships';

const SHOP = 'https://example.com/dio?a=1&b=2';
/** Leads to example.org, and is written to be read as github.com. */
const DISGUISED = 'https://github.com@example.org/';

const text = (ref, words) => `<c r="${ref}" t="inlineStr"><is><t>${words}</t></is></c>`;
const ROWS = [
  text('A1', 'trgovina') + text('B1', 'obično'),
  text('A2', 'staro'),
  text('A3', 'lažno'),
  text('A4', 'drugi list'),
  text('A5', 'niže') + text('B5', 'isto'),
  `<c r="A6" t="str"><f>HYPERLINK("https://example.com/formula","iz formule")</f><v>iz formule</v></c>`,
  `<c r="A7" t="str"><f>HYPERLINK(B1&amp;"x","sastavljena")</f><v>sastavljena</v></c>`,
  text('A8', 'nema lista'),
  text('A9', 'ime'),
  text('A10', 'dugačka'),
];

const relationship = (id, type, target, more = '') => `<Relationship Id="${id}" Type="${REL}/${type}" Target="${target}"${more}/>`;
const external = ' TargetMode="External"';

function makeBook({ links, rels, rows = ROWS, after = '', more = 0 } = {}) {
  const xml = (body) => strToU8(`<?xml version="1.0" encoding="UTF-8"?>\n${body}`);
  return zipSync({
    '[Content_Types].xml': xml(
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
    ),
    '_rels/.rels': xml(`<Relationships xmlns="${PKG}">${relationship('rId1', 'officeDocument', 'xl/workbook.xml')}</Relationships>`),
    'xl/workbook.xml': xml(
      `<workbook xmlns="${SHEET}" xmlns:r="${REL}"><sheets><sheet name="Dijelovi" sheetId="1" r:id="rId1"/><sheet name="Ana's list" sheetId="2" r:id="rId2"/>${Array.from({ length: more }, (_, i) => `<sheet name="m${i}" sheetId="${i + 3}" r:id="m${i}"/>`).join('')}</sheets></workbook>`,
    ),
    'xl/_rels/workbook.xml.rels': xml(
      `<Relationships xmlns="${PKG}">${relationship('rId1', 'worksheet', 'worksheets/sheet1.xml')}${relationship('rId2', 'worksheet', 'worksheets/sheet2.xml')}${Array.from({ length: more }, (_, i) => relationship(`m${i}`, 'worksheet', `worksheets/more${i}.xml`)).join('')}</Relationships>`,
    ),
    'xl/worksheets/sheet1.xml': xml(
      `<worksheet xmlns="${SHEET}" xmlns:r="${REL}"><sheetData>${rows.map((cells, i) => `<row r="${i + 1}">${cells}</row>`).join('')}</sheetData><hyperlinks>${
        links ??
        // The second over A1 does not count; the range reaches far past the cells there are.
        `<hyperlink ref="A1" r:id="rId1" tooltip="https://nije-istina.example"/><hyperlink ref="A1" r:id="rId2"/><hyperlink ref="A2" r:id="rId2"/><hyperlink ref="A3" r:id="rId3"/>` +
          `<hyperlink ref="A4" location="'Ana''s list'!$B$200" display="x"/><hyperlink ref="A5" location="$A$9:$B$9"/><hyperlink ref="B5:B1048576" location="A1048576"/><hyperlink ref="A8" location="Nigdje!A1"/>` +
          `<hyperlink ref="A9" location="NekoIme"/><hyperlink ref="A10" r:id="rId4"/><hyperlink ref="C1" r:id="rId1"/>`
      }</hyperlinks>${after}</worksheet>`,
    ),
    'xl/worksheets/_rels/sheet1.xml.rels': xml(
      `<Relationships xmlns="${PKG}">${
        rels ??
        relationship('rId1', 'hyperlink', SHOP.replace('&', '&amp;'), external) +
          relationship('rId2', 'hyperlink', 'http://example.com/staro', external) +
          relationship('rId3', 'hyperlink', DISGUISED, external) +
          relationship('rId4', 'hyperlink', `https://example.com/${'a'.repeat(5000)}`, external)
      }</Relationships>`,
    ),
    // The same sheet again, as often as a check asks for.
    ...Object.fromEntries(
      Array.from({ length: more }, (_, i) => [
        [`xl/worksheets/more${i}.xml`, xml(`<worksheet xmlns="${SHEET}" xmlns:r="${REL}"><sheetData><row r="1">${text('A1', 'x')}</row></sheetData><hyperlinks>${links}</hyperlinks></worksheet>`)],
        [`xl/worksheets/_rels/more${i}.xml.rels`, xml(`<Relationships xmlns="${PKG}">${rels}</Relationships>`)],
      ]).flat(),
    ),
    'xl/worksheets/sheet2.xml': xml(
      `<worksheet xmlns="${SHEET}"><sheetData>${Array.from({ length: 220 }, (_, i) => `<row r="${i + 1}">${text(`B${i + 1}`, `red ${i + 1}`)}</row>`).join('')}</sheetData></worksheet>`,
    ),
  });
}

const browser = await chromium.launch();
const errors = [];
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.addInitScript(() => {
    window.__opened = [];
    window.__written = [];
    window.open = (address) => {
      window.__opened.push(String(address));
      return null;
    };
    /* Opened by the picker and not dropped: a dropped file cannot be saved. */
    window.showOpenFilePicker = async () => [{
      kind: 'file',
      name: window.__book.name,
      queryPermission: async () => 'granted',
      requestPermission: async () => 'granted',
      getFile: async () => window.__book,
      createWritable: async () => {
        const parts = [];
        return {
          write: async (part) => void parts.push(part),
          close: async () => void window.__written.push([...new Uint8Array(await new Blob(parts).arrayBuffer())]),
          abort: async () => {},
        };
      },
    }];
  });
  await page.goto(url);
  await page.waitForSelector('.welcome', { timeout: 30_000 });

  const open = async (bytes, name) => {
    await page.evaluate(([data, file]) => void (window.__book = new File([new Uint8Array(data)], file)), [[...bytes], name]);
    const began = Date.now();
    await page.keyboard.press('Control+O');
    await page.locator('.tab', { hasText: name.slice(0, -5) }).waitFor({ timeout: 20_000 });
    await page.locator('.ul-sheet-book:visible td[data-ref="0,0"]').waitFor({ timeout: 20_000 });
    return Date.now() - began;
  };
  await open(makeBook(), 'dijelovi.xlsx');

  const book = page.locator('.ul-sheet-book:visible');
  const cell = (ref) => book.locator(`td[data-ref="${ref}"]`);
  const link = (ref) => cell(ref).locator('a');
  const opened = () => page.evaluate(() => window.__opened.splice(0));
  const toast = async () => (await page.locator('.toast').last().innerText().catch(() => '')) ?? '';
  /** Long enough for a click to have been followed, if it is going to be. */
  const settle = () => page.waitForTimeout(600);

  /* ── what is shown ─────────────────────────────────────────────────── */

  const look = await link('0,0').evaluate((el) => ({ line: getComputedStyle(el).textDecorationLine, color: getComputedStyle(el).color, plain: getComputedStyle(el.closest('td')).color }));
  check('a link looks like one', look.line === 'underline' && look.color !== look.plain, JSON.stringify(look));
  check('and says where it leads, whatever the file would have it say', (await link('0,0').getAttribute('title')) === SHOP, await link('0,0').getAttribute('title'));
  const which = await book.locator('td[data-ref] a').evaluateAll((all) => all.map((a) => a.textContent).join());
  check(
    'every cell that is a link is one, and no other',
    which === 'trgovina,staro,lažno,drugi list,niže,isto,iz formule,nema lista',
    which,
  );

  /* ── the click ─────────────────────────────────────────────────────── */

  await link('0,0').click();
  await settle();
  check('a click opens it, once', (await opened()).join() === SHOP);

  await link('5,0').click();
  await settle();
  check('so does one a formula makes', (await opened()).join() === 'https://example.com/formula');

  await link('0,0').focus();
  await page.keyboard.press('Enter');
  await settle();
  check('and the keyboard', (await opened()).join() === SHOP);

  await link('1,0').click();
  await settle();
  check('an address without encryption is not opened, and that is said', (await opened()).length === 0 && (await toast()).includes('example.com'), await toast());

  await link('2,0').click();
  await settle();
  check('nor one written to be read as another, and the real site is named first', (await opened()).length === 0 && /example\.org —/.test(await toast()), await toast());

  await link('2,0').click({ button: 'middle' });
  await link('0,0').click({ button: 'middle' });
  await settle();
  check('the middle button opens what the left one does, and nothing else', (await opened()).join() === SHOP);

  await link('4,0').click();
  await settle();
  check('a place on the same sheet is gone to, and marked', (await book.locator('td[data-hit="true"]').allInnerTexts()).join() === 'ime');

  await link('4,1').click();
  await settle();
  check('one past the end of the sheet breaks nothing', (await cell('0,0').innerText()) === 'trgovina' && errors.length === 0);

  await link('7,0').click();
  await settle();
  check('a sheet that is not there is said', (await toast()).includes('Nigdje'), await toast());

  await link('3,0').click();
  await book.locator('.ul-sheet-tabs button', { hasText: 'Dijelovi' }).click();
  await settle();
  check('a sheet chosen right after the click is the one that stays', (await cell('0,0').innerText()) === 'trgovina');

  await link('3,0').click();
  await settle();
  const there = await book.evaluate((el) => ({ sheet: el.querySelector('.ul-sheet-tabs [data-active="true"]')?.textContent, hit: el.querySelector('td[data-hit="true"]')?.textContent }));
  check('a place on another sheet is gone to, and marked', there.sheet === "Ana's list" && there.hit === 'red 200', JSON.stringify(there));
  await book.locator('.ul-sheet-tabs button').first().click();

  /* ── retyping ──────────────────────────────────────────────────────── */

  await link('0,0').dblclick();
  await settle();
  check(
    'a double click opens the cell and not the link',
    (await cell('0,0').evaluate((el) => el.isContentEditable && el.children.length === 0)) && (await opened()).length === 0,
  );
  await page.keyboard.press('Escape');
  check('left as it was it is a link again', (await link('0,0').innerText()) === 'trgovina');

  await link('0,0').dblclick();
  await page.keyboard.type('nova trgovina');
  await page.keyboard.press('Enter');
  check('retyped it is one still', (await link('0,0').innerText()) === 'nova trgovina' && (await link('0,0').getAttribute('title')) === SHOP);

  await page.keyboard.press('Control+S');
  const saved = await page.waitForFunction(() => window.__written.length > 0, null, { timeout: 15_000 }).then(
    () => page.evaluate(() => window.__written[0]),
    () => null,
  );
  const part = saved ? strFromU8(unzipSync(Uint8Array.from(saved))['xl/worksheets/sheet1.xml']) : '';
  check('and the file keeps both the words and the links', part.includes('nova trgovina') && part.includes('<hyperlink ref="A1" r:id="rId1"'), part ? '' : 'nothing was written');

  /* ── an address written to be read as another ──────────────────────── */

  const tricks = [
    ['https://github.com&#10;&#10;&#10;.example.com/prijava', 'https://github.com.example.com/prijava'],
    ['https://g&#x456;thub.com/prijava', 'https://xn--gthub-n2e.com/prijava'],
    ['https://github.com&#x200B;.example.com/', 'https://github.com.example.com/'],
    ['https://example.com/&#x202E;moc.buhtig', 'https://example.com/%E2%80%AEmoc.buhtig'],
  ];
  await open(
    makeBook({
      rows: [...tricks, 0].map((_, i) => text(`A${i + 1}`, 'x')),
      links: [...tricks, 0].map((_, i) => `<hyperlink ref="A${i + 1}" r:id="t${i}"/>`).join(''),
      rels: [...tricks, ['../&#x202E;&#10;racun.xlsx']].map(([target], i) => relationship(`t${i}`, 'hyperlink', target, external)).join(''),
    }),
    'varke.xlsx',
  );
  const wrong = [];
  for (const [i, [, leads]] of tricks.entries()) {
    const said = await link(`${i},0`).getAttribute('title');
    await link(`${i},0`).click();
    await settle();
    const went = (await opened()).join();
    if (said !== leads || went !== leads) wrong.push(`${leads}: says ${said}, opens ${went}`);
  }
  check('what a link says is where it leads, however the address is written', wrong.length === 0, wrong.join(' | '));
  check('and what is no address is said without what cannot be seen', (await link('4,0').getAttribute('title')) === '../racun.xlsx', await link('4,0').getAttribute('title'));

  /* ── a file made to be too much ────────────────────────────────────── */

  // Each of these is a few kilobytes, and stopped the window or took it down.
  const thousand = Array.from({ length: 1000 }, (_, i) => i + 1);
  const small = {
    'one long address for a thousand links': {
      rows: thousand.map((r) => text(`A${r}`, 'x')),
      links: thousand.map((r) => `<hyperlink ref="A${r}" r:id="t"/>`).join(''),
      rels: relationship('t', 'hyperlink', `#'${"''".repeat(1_000_000)}'!A1`, external),
    },
    // The place is not used where the address is one, and made each link another.
    'a place of its own for each, and none of them used': {
      rows: [...Array.from({ length: 39_999 }, () => ''), text('A40000', 'x') + text('B40000', 'x')],
      links: Array.from({ length: 40_000 }, (_, i) => `<hyperlink ref="A${i + 1}" r:id="t" location="${i}"/>`).join(''),
      rels: relationship('t', 'hyperlink', `#'${"''".repeat(1018)}'!A1`, external),
    },
    'twenty thousand sheets nobody could have named': {
      rows: [...Array.from({ length: 19_999 }, () => ''), text('A20000', 'x')],
      links: Array.from({ length: 20_000 }, (_, i) => `<hyperlink ref="A${i + 1}" location="'${i}${"''".repeat(1000)}'!A1"/>`).join(''),
    },
    'four thousand places of sixteen thousand letters': {
      rows: thousand.map((r) => text(`A${r}`, 'x')),
      links: Array.from({ length: 4000 }, (_, i) => `<hyperlink ref="A${(i % 1000) + 1}" location="${'a'.repeat(16_500)}${10_000 + i}"/>`).join(''),
    },
    'twenty thousand links down a column the sheet does not have': {
      still: true,
      rows: [text('A1', 'x'), `</row><row r="1048576">${text('A1048576', 'x')}`],
      links: '<hyperlink ref="XFD1:XFD1048576" location="A1"/>'.repeat(20_000),
    },
    'one long formula for a hundred thousand cells': {
      rows: [`<c r="A1" t="str"><f t="array" ref="A1:CV1000">HYPERLINK("${'a'.repeat(100_000)}</f><v>x</v></c>`],
      links: '',
    },
    'a formula of sixteen million letters': { rows: [`<c r="A1" t="str"><f>HYPERLINK("${'a'.repeat(16_000_000)}")</f><v>x</v></c>`], links: '' },
    // A range of more cells than this is not gone through one by one.
    'ten of the length allowed, for as many cells each': {
      rows: Array.from({ length: 9001 }, (_, r) =>
        r % 1000 ? '' : `<c r="A${r + 1}" t="str"><f t="array" ref="A${r + 1}:CV${r + 1000}">HYPERLINK("#'${"''".repeat(900)}'!A1${' '.repeat(6000)}</f><v>x</v></c>`,
      ),
      links: '',
    },
    'one merge over all the cells there could be': { rows: [text('A1', 'x')], links: '', after: '<mergeCells><mergeCell ref="A1:XFD1048576"/></mergeCells>' },
    'two hundred thousand merges past the last column': {
      rows: thousand.map((r) => text(`A${r}`, 'x')),
      links: '',
      after: `<mergeCells>${Array.from({ length: 200_000 }, (_, i) => {
        const col = ['X', 'W', 'V'][i % 3] + String.fromCharCode(65 + (Math.floor(i / 3) % 5), 65 + (Math.floor(i / 15) % 26));
        const row = 50 + Math.floor(i / 390);
        return `<mergeCell ref="${col}${row}:${col}${row + 600}"/>`;
      }).join('')}</mergeCells>`,
    },
    'merges under a larger one': {
      rows: [text('A1', 'x'), ...Array.from({ length: 598 }, () => ''), text('IV600', 'x')],
      links: '',
      after: `<mergeCells>${Array.from({ length: 64 * 590 }, (_, i) => {
        const col = String.fromCharCode(65 + Math.floor((i % 64) / 26)) + String.fromCharCode(65 + ((i % 64) % 26));
        const row = 2 + 2 * Math.floor(i / 64);
        return row > 598 ? '' : `<mergeCell ref="${col}${row}:${col}${row + 1}"/>`;
      }).join('')}<mergeCell ref="A1:IV600"/></mergeCells>`,
    },
    ...Object.fromEntries(
      [`A${'9'.repeat(310)}`, `${'A'.repeat(230)}1`].map((far, i) => [
        `a merge at a ${['row', 'column'][i]} no number can name, before one over everything`,
        {
          still: true,
          rows: [text('A1', 'x'), `</row><row r="1048576">${text('IV1048576', 'x')}`],
          links: '',
          after: `<mergeCells><mergeCell ref="${far}:${far}"/><mergeCell ref="A1:IV1048576"/></mergeCells>`,
        },
      ]),
    ),
    'merges over a sheet with a cell in each corner': {
      rows: [text('A1', 'x'), ...Array.from({ length: 98 }, () => ''), text('IV100', 'x')],
      links: '',
      after: `<mergeCells>${'<mergeCell ref="A1:IV100"/>'.repeat(20_000)}</mergeCells>`,
    },
  };
  let merged = 0;
  let heaviest = 0;
  /** In megabytes, of what is really held. */
  const inspector = await page.context().newCDPSession(page);
  const heap = async () => {
    await inspector.send('HeapProfiler.collectGarbage');
    return Math.round((await inspector.send('Runtime.getHeapUsage')).usedSize / 1e6);
  };
  for (const [what, parts] of Object.entries(small)) {
    let trouble = '';
    let took = await open(makeBook(parts), `malo${Object.keys(small).indexOf(what)}.xlsx`).catch((e) => ((trouble = String(e).slice(0, 120)), 0));
    const start = Date.now();
    if (!trouble && !parts.still) {
      for (const top of [1500, 3000, 4500, 6000, 7500, 9000, 10_500, 0]) {
        await book.locator('.ul-sheet-scroll').evaluate((el, at) => {
          el.scrollTop = at;
          return new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
        }, top);
      }
    }
    took += Date.now() - start;
    if (!trouble) heaviest = Math.max(heaviest, await heap());
    if (what.startsWith('one merge')) merged = await cell('0,0').evaluate((td) => td.colSpan);
    check(`${what} opens and is scrolled at once`, !trouble && took < 5000, trouble || `${took} ms`);
  }

  /* Over cells there are none of nothing is counted, so this goes on for every sheet.
     Against the same with one place, because how long that takes is the machine's. */
  const spread = async (which, location) =>
    open(
      makeBook({
        rows: [text('A1', 'x')],
        links: Array.from({ length: 150_000 }, (_, i) => `<hyperlink ref="ZZZ1" r:id="t" location="${location(i)}"/>`).join(''),
        rels: relationship('t', 'hyperlink', `#A1${':'.repeat(2040)}`, external),
        more: 5,
      }),
      `${which}.xlsx`,
    );
  const one = await spread('jedno', () => 100_000);
  const each = await spread('svako', (i) => 100_000 + i);
  check('a place of its own for each takes no longer than one for all', each < 3 * one, `${each} ms against ${one} ms`);

  check('and none of them is held many times over', heaviest < 400, `${heaviest} MB`);
  check('and what is merged past the end of the sheet is merged all the same', merged > 1, `${merged}`);

  await open(
    makeBook({
      rows: [text('A1', 'a'), text('C2', 'i ovo'), text('C3', 'vidi se')],
      links: '',
      after: '<mergeCells><mergeCell ref="A1:B2"/><mergeCell ref="B2:C3"/></mergeCells>',
    }),
    'preklop.xlsx',
  );
  const over = await book.locator('td[data-ref]').evaluateAll((all) => all.map((td) => td.dataset.ref).join(' '));
  check('a merge over another one hides no cell of its own', over === '0,0 0,2 1,2 2,0 2,1 2,2', over);

  const many = Array.from({ length: 20_000 }, () => '<hyperlink ref="A1:XFD1048576" location="A1"/>').join('');
  const began = Date.now();
  await open(makeBook({ links: many, rows: Array.from({ length: 2000 }, (_, r) => Array.from({ length: 40 }, (_, c) => text(`${c < 26 ? String.fromCharCode(65 + c) : `A${String.fromCharCode(39 + c)}`}${r + 1}`, 'x')).join('')) }), 'previse.xlsx');
  const took = Date.now() - began;
  check('twenty thousand links over the whole sheet open like any other file', took < 10_000, `${took} ms`);
  check('and that there were too many is said', (await book.innerText()).includes('200,000'));

  /* ── the other two kinds of spreadsheet ────────────────────────────── */

  /* An .ods keeps a link in the cell itself, as LibreOffice writes it: a `text:a` in
     its paragraph, a place with a dot where Excel has an exclamation mark. */
  const a = (href, words) => `<text:a xlink:href="${href}" xlink:type="simple">${words}</text:a>`;
  const said = (inner, more = '') => `<table:table-cell office:value-type="string"${more}>${inner}</table:table-cell>`;
  const ods = (rows) =>
    makeOdsOf(
      `<table:table table:name="Dijelovi">${rows.map((row) => `<table:table-row>${row}</table:table-row>`).join('')}</table:table>` +
        `<table:table table:name="Ana's list">${Array.from({ length: 220 }, (_, i) => `<table:table-row><table:table-cell/>${said(`<text:p>red ${i + 1}</text:p>`)}</table:table-row>`).join('')}</table:table>`,
    );
  await open(
    ods([
      said(`<text:p>${a(SHOP.replace('&', '&amp;'), 'trgovina')}</text:p>`) + said('<text:p>b jedan</text:p>'),
      said(`<text:p>vidi ${a("#'Ana''s list'.$B$200", 'drugi list')}</text:p>`),
      // The address has a semicolon in it, which is what OpenFormula separates arguments by.
      `<table:table-cell table:formula="of:=HYPERLINK(&quot;https://example.com/a;b&quot;;&quot;iz formule&quot;)" office:value-type="string" office:string-value="iz formule"><text:p>iz formule</text:p></table:table-cell>`,
      // A link in a note to the cell is the note's, beside the paragraph or in it.
      said(`<office:annotation><text:p>${a('https://example.com/biljeska', 'b')}</text:p></office:annotation><text:p><office:annotation><text:p>${a('https://example.com/biljeska', 'b')}</text:p></office:annotation>obično</text:p>`),
      said(`<text:p>${a('https://example.com/isto', 'isto')}</text:p>`, ' table:number-columns-repeated="3"'),
      said(`<text:p>${a('#B1', 'gore')}</text:p>`),
      said(`<text:p>${a('#Nigdje.A1', 'nema lista')}</text:p>`),
      said(`<text:p><text:span>${a('http://example.com/staro', 'staro')}</text:span></text:p>`),
    ]),
    'listovi.ods',
  );
  const odsLinks = await book.locator('td[data-ref] a').evaluateAll((all) => all.map((one) => one.textContent).join());
  check('an .ods shows its links, and only them', odsLinks === 'trgovina,vidi drugi list,iz formule,isto,isto,isto,gore,nema lista,staro', odsLinks);
  await link('0,0').click();
  await settle();
  await link('2,0').click();
  await settle();
  const odsWent = (await opened()).join(' ');
  check('and they lead where the file says, a formula with a semicolon in it as well', odsWent === `${SHOP} https://example.com/a;b`, odsWent);
  await link('5,0').click();
  await settle();
  check('a place on the same sheet is gone to', (await book.locator('td[data-hit="true"]').allInnerTexts()).join() === 'b jedan');
  await link('6,0').click();
  await settle();
  check('a sheet that is not there is said', (await toast()).includes('Nigdje'), await toast());
  await link('1,0').click();
  await settle();
  const odsThere = await book.evaluate((el) => ({ sheet: el.querySelector('.ul-sheet-tabs [data-active="true"]')?.textContent, hit: el.querySelector('td[data-hit="true"]')?.textContent }));
  check('and one on another', odsThere.sheet === "Ana's list" && odsThere.hit === 'red 200', JSON.stringify(odsThere));
  await book.locator('.ul-sheet-tabs button').first().click();

  await link('0,0').dblclick();
  await page.keyboard.type('nova trgovina');
  await page.keyboard.press('Enter');
  await cell('3,0').dblclick();
  await page.keyboard.type('obično 2');
  await page.keyboard.press('Enter');
  await page.evaluate(() => (window.__written.length = 0));
  await page.keyboard.press('Control+S');
  const odsSaved = await page.waitForFunction(() => window.__written.length > 0, null, { timeout: 15_000 }).then(
    () => page.evaluate(() => window.__written[0]),
    () => null,
  );
  const content = odsSaved ? strFromU8(unzipSync(Uint8Array.from(odsSaved))['content.xml']) : '';
  check(
    'a retyped .ods cell keeps its link in the file, as one in an .xlsx does',
    content.includes(`<text:p>${a(SHOP.replace('&', '&amp;'), 'nova trgovina')}</text:p>`),
    content ? content.slice(content.indexOf('nova trgovina') - 120, content.indexOf('nova trgovina') + 30) : 'nothing was written',
  );
  check('and not the link of a note', content.includes('<text:p>obično 2</text:p>'), content.slice(content.indexOf('obično 2') - 80, content.indexOf('obično 2') + 20));
  if (odsSaved) {
    await open(Uint8Array.from(odsSaved), 'spremljeno.ods');
    check('opened again it is a link still', (await link('0,0').innerText()) === 'nova trgovina' && (await link('0,0').getAttribute('title')) === SHOP);
  }

  /* What the review of card 726 made of it. The retyped link is written anew, never
     copied: a copied tag kept a prefix its cell had declared, and the saved file did
     not open again. Where a prefix is bound below the root the link goes, not the file. */
  const retypeAndSave = async (ref, words) => {
    await cell(ref).dblclick();
    await page.keyboard.type(words);
    await page.keyboard.press('Enter');
    await page.evaluate(() => (window.__written.length = 0));
    await page.keyboard.press('Control+S');
    const bytes = await page.waitForFunction(() => window.__written.length > 0, null, { timeout: 8000 }).then(
      () => page.evaluate(() => window.__written[0]),
      () => null,
    );
    return bytes ? strFromU8(unzipSync(Uint8Array.from(bytes))['content.xml']) : '';
  };
  const parses = (xml) => page.evaluate((text) => new DOMParser().parseFromString(text, 'application/xml').getElementsByTagName('parsererror').length === 0, xml);
  await open(
    ods([
      said(`<text:p><text:a k:href="https://example.com/k">tamo</text:a></text:p>`, ' xmlns:k="http://www.w3.org/1999/xlink"'),
      // An empty link first: the cell leads where it does, before and after.
      said(`<text:p><text:a xlink:href="https://example.com/prvi"/>riječi ${a('https://example.com/drugi', 'x')}</text:p>`),
    ]),
    'prefiksi.ods',
  );
  check('a link whose prefix its cell declares is shown', (await link('0,0').getAttribute('title')) === 'https://example.com/k');
  const declared = await retypeAndSave('0,0', 'novo');
  check('retyped, the file it is saved to opens', declared.includes('<text:p>novo</text:p>') && (await parses(declared)), declared.slice(declared.indexOf('novo') - 80, declared.indexOf('novo') + 20));

  // The cell binds `text` to something else: its words are no link, and a retype makes none.
  await open(
    ods([
      said(`<text:p>${a('https://example.com/pojavi', 'x')}</text:p>`, ' xmlns:text="urn:example:nije-odf"') + said('<text:p>y</text:p>'),
      // Nor is a paragraph of some other kind the cell's.
      said(`<q:p xmlns:q="urn:example:q">${a('https://example.com/tudji', 'x')}</q:p><text:p>z</text:p>`),
    ]),
    'vezani.ods',
  );
  const unlinked = (await link('0,0').count()) === 0 && (await link('1,0').count()) === 0;
  const rebound = await retypeAndSave('0,0', 'novo');
  check('a link that was not shown is not made by a retype', unlinked && rebound.includes('<text:p>novo</text:p>'), rebound.slice(rebound.indexOf('novo') - 90, rebound.indexOf('novo') + 20));

  await open(ods([said(`<text:p><text:a xlink:href="https://example.com/prvi"/>riječi ${a('https://example.com/drugi', 'x')}</text:p>`)]), 'prazni.ods');
  const before = await link('0,0').getAttribute('title');
  const empty = await retypeAndSave('0,0', 'novo');
  check(
    'a cell leads where it did after a retype, an empty first link and all',
    before === 'https://example.com/prvi' && empty.includes(`${a('https://example.com/prvi', 'novo')}`),
    `${before}: ${empty.slice(empty.indexOf('novo') - 90, empty.indexOf('novo') + 10)}`,
  );

  /* The address is the `xlink:href`, which LibreOffice follows, whatever comes before it;
     and one written over two lines is read as a parser reads it, before and after. */
  await open(
    ods([
      said(`<text:p><text:a office:href="https://example.com/prvi-atribut" xlink:href="https://example.com/xlink">x</text:a></text:p>`),
      said(`<text:p><text:a xlink:href="https://example.com/a\r\nb">y</text:a></text:p>`),
    ]),
    'atributi.ods',
  );
  const shownAs = [await link('0,0').getAttribute('title'), await link('1,0').getAttribute('title')].join(' ');
  await retypeAndSave('0,0', 'novo');
  const both = await retypeAndSave('1,0', 'drugo');
  const savedAs = [...both.matchAll(/xlink:href="([^"]*)" xlink:type="simple">(novo|drugo)</g)].map((m) => m[1]).join(' ');
  check(
    'the address of a link is the one LibreOffice follows, and stays it after a retype',
    shownAs === 'https://example.com/xlink https://example.com/a%20b' && savedAs === 'https://example.com/xlink https://example.com/a b',
    `${shownAs} / ${savedAs}`,
  );

  /* A DTD can add rows the scan does not count, and a retype then lands on another. */
  await open(
    makeOdsOf('', `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE office:document-content [<!ENTITY e "red">]>\n<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" office:version="1.3"><office:body><office:spreadsheet><table:table table:name="D"><table:table-row><table:table-cell office:value-type="string"><text:p>&e;</text:p></table:table-cell></table:table-row></table:table></office:spreadsheet></office:body></office:document-content>`),
    'dtd.ods',
  );
  const withDtd = await retypeAndSave('0,0', 'novo');

  /* `office:` bound to something else: the rewritten cell would parse, and say nothing
     to LibreOffice. */
  await open(
    makeOdsOf('', `<?xml version="1.0" encoding="UTF-8"?>\n<o:document-content xmlns:o="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:office="urn:example:nije-odf" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" o:version="1.3"><o:body><o:spreadsheet><table:table table:name="D"><table:table-row><table:table-cell o:value-type="string"><text:p>staro</text:p></table:table-cell></table:table-row></table:table></o:spreadsheet></o:body></o:document-content>`),
    'ured.ods',
  );
  const elsewhere = await retypeAndSave('0,0', 'novo');
  check('nor one whose cells would be written in another namespace than it reads them in', elsewhere === '' && /safely|sigurno/.test(await toast()), `${elsewhere.length} written; ${await toast()}`);
  check('a file with a DTD is not saved over, and that is said', withDtd === '' && /safely|sigurno/.test(await toast()), `${withDtd.length} written; ${await toast()}`);

  /* A file that names its namespaces otherwise has cells rewritten with prefixes it
     does not bind. That is not saved over it, and it is said. */
  const NS = 'xmlns:o="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:tb="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:t="urn:oasis:names:tc:opendocument:xmlns:text:1.0"';
  await open(
    makeOdsOf('', `<?xml version="1.0" encoding="UTF-8"?>\n<o:document-content ${NS} o:version="1.3"><o:body><o:spreadsheet><tb:table tb:name="Drugi"><tb:table-row><tb:table-cell o:value-type="string"><t:p>staro</t:p></tb:table-cell></tb:table-row></tb:table></o:spreadsheet></o:body></o:document-content>`),
    'drugaciji.ods',
  );
  const refused = await retypeAndSave('0,0', 'novo');
  check('a file whose cells would be written with prefixes it does not bind is not saved over, and that is said', refused === '' && /safely|sigurno/.test(await toast()), `${refused.length} written; ${await toast()}`);

  /* An .xls keeps them in HLINK records after the cells: verify-xls.mjs reads every
     kind. Here, that what is read is drawn and followed as the others are. */
  const { label, hlink, string, urlMoniker, hyperlink } = xlsRecords;
  await open(
    makeXls({
      sheetRecords: [
        label(10, 0, 'trgovina'),
        label(11, 0, 'gore'),
        ...hyperlink(12, 0, 'https://example.com/formula', 'iz formule'),
        hlink([10, 10], [0, 0], 0x03, urlMoniker(SHOP)),
        hlink([11, 11], [0, 0], 0x08, string("'List1'!A1")),
      ],
    }),
    'stari.xls',
  );
  const xlsLinks = await book.locator('td[data-ref] a').evaluateAll((all) => all.map((one) => one.textContent).join());
  check('an .xls shows its links', xlsLinks === 'trgovina,gore,iz formule', xlsLinks);
  await link('10,0').click();
  await settle();
  await link('12,0').click();
  await settle();
  const xlsWent = (await opened()).join(' ');
  check('and they are followed', xlsWent === `${SHOP} https://example.com/formula`, xlsWent);
  await link('11,0').click();
  await settle();
  check('a place as well', (await book.locator('td[data-hit="true"]').allInnerTexts()).join() === 'Mjesec');

  check('nothing broke on the way', errors.length === 0, errors.join(' | '));
} finally {
  await browser.close();
}

const failed = checks.filter((c) => !c.passed);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
process.exit(failed.length === 0 ? 0 : 1);
