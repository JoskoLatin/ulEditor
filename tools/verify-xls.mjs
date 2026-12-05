/**
 * The old binary Excel reader, checked against a file built byte by byte.
 *
 * The fixture is assembled by hand (see `makeXls` in fixtures.mjs), so every
 * assertion here reads back something that was deliberately put in: the shared
 * strings — one of them cut in half by a CONTINUE record, which is the split
 * that garbles real workbooks — the number under its format, the date packed
 * as an RK integer, the merge, and the two honest refusals: a BIFF5 file and
 * a compound file with no workbook in it.
 *
 *   node tools/verify-xls.mjs
 */

import { unzipSync, strFromU8 } from 'fflate';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { makeXls, xlsRecords } from './fixtures.mjs';
import './ts-resolve.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { readXls } = await import(
  pathToFileURL(resolve(ROOT, 'packages/editor-office/src/xls.ts')).href
);
const { buildXlsx, convertedName } = await import(
  pathToFileURL(resolve(ROOT, 'packages/editor-office/src/xlsx-write.ts')).href
);
/* `findCells` reads a worksheet by scanning its text, with no DOM — which is
   why the structure of the written file can be checked here at all. Reading it
   back through `readXlsx` needs a browser, so that half is checked in
   verify-ui.mjs, where one genuinely runs. */
const { findCells } = await import(
  pathToFileURL(resolve(ROOT, 'packages/editor-office/src/xlsx-edit.ts')).href
);

/* The workbook is Croatian, and its numbers are checked in Croatian; how a
   number is written follows the interface language (formatNumber), which
   outside a browser is set here. */
const { setLocale } = await import(
  pathToFileURL(resolve(ROOT, 'packages/i18n/src/index.ts')).href
);
setLocale('hr');

const checks = [];
function check(name, passed, detail = '') {
  checks.push({ name, passed, detail });
  console.log(`[${passed ? '  ok  ' : ' FAIL '}] ${name}${detail ? `  — ${detail}` : ''}`);
}

/* ── the whole file, read back ───────────────────────────────────────── */

const workbook = readXls(makeXls());
const sheet = workbook.sheets[0];

check('the sheet is found under its name', sheet?.name === 'List1', sheet?.name);
check('the workbook carries no archive to write back into', workbook.archive === undefined);
check(
  'so it says a save means a conversion, and what that costs',
  workbook.convert?.losses.length === 2 &&
    workbook.convert.losses.some((loss) => /Styling/.test(loss)),
  JSON.stringify(workbook.convert?.losses),
);

const text = (row, col) => sheet.cells.get(`${row},${col}`)?.text;
const kind = (row, col) => sheet.cells.get(`${row},${col}`)?.kind;

check('a compressed shared string arrives', text(0, 0) === 'Mjesec', text(0, 0));
check('a wide one keeps its diacritics', text(1, 0) === 'Siječanj', text(1, 0));
check(
  'the amount is drawn under its number format',
  text(1, 1) === '1.234,50' && kind(1, 1) === 'number',
  `${text(1, 1)} (${kind(1, 1)})`,
);
check(
  'an RK integer under a date format is a date',
  text(1, 2) === '15.06.2026.' && kind(1, 2) === 'date',
  `${text(1, 2)} (${kind(1, 2)})`,
);
check('the merge is carried over', JSON.stringify(sheet.merges[0]) === '{"row":2,"col":0,"rows":1,"cols":2}', JSON.stringify(sheet.merges[0]));

/* ── the split string ────────────────────────────────────────────────── */

/* A shared string cut mid-word by a CONTINUE record, resuming under its own
   flags byte. Reading the table as one flat buffer garbles exactly this. */
const split = readXls(makeXls({ splitSst: true }));
const splitSheet = split.sheets[0];
check(
  'a string cut in half by a CONTINUE comes back whole',
  splitSheet.cells.get('1,0')?.text === 'Siječanj',
  splitSheet.cells.get('1,0')?.text,
);
check(
  'and the string after the cut is not shifted',
  splitSheet.cells.get('3,0')?.text === 'uniquexls',
  splitSheet.cells.get('3,0')?.text,
);

/* ── the refusals ────────────────────────────────────────────────────── */

{
  let message = '';
  try {
    readXls(makeXls({ biff5: true }));
  } catch (err) {
    message = err.message;
  }
  check('a BIFF5 file is refused with directions', /Excel 5\.0\/95/.test(message), message);
}

{
  let message = '';
  try {
    readXls(new Uint8Array(600));
  } catch (err) {
    message = err.message;
  }
  check('a file with no workbook stream says so', message.length > 0, message);
}

/* ── the conversion ──────────────────────────────────────────────────── */

/*
 * What makes the old format editable: the grid is written out as a fresh
 * .xlsx. The check is not that a file appeared but that the whole grid is in
 * it — a conversion that silently drops a column would pass any weaker
 * assertion — and that the parts a spreadsheet program insists on are there,
 * since a workbook missing one of them does not open at all.
 */
{
  const bytes = buildXlsx(workbook.sheets);
  const archive = unzipSync(bytes);

  check(
    'the converted file has the parts a workbook must have',
    ['[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels', 'xl/styles.xml', 'xl/worksheets/sheet1.xml'].every(
      (path) => archive[path],
    ),
    Object.keys(archive).join(', '),
  );

  const sheetXml = strFromU8(archive['xl/worksheets/sheet1.xml']);
  const spans = findCells(sheetXml);
  const written = spans.rows.reduce((n, row) => n + row.cells.length, 0);
  check('with every cell that was in the grid', written === sheet.cells.size, `${written} of ${sheet.cells.size}`);

  check(
    'the diacritics survive the conversion',
    sheetXml.includes('<t xml:space="preserve">Siječanj</t>'),
  );
  check('the amount keeps its value', sheetXml.includes('<v>1234.5</v>'));
  check('and the date stays the serial its format draws', sheetXml.includes('<v>46188</v>'));

  /* A number without its format is a serial number where a date should be, so
     the styles the cells point at have to be in the file. */
  const styles = strFromU8(archive['xl/styles.xml']);
  const dateCell = spans.rows.find((r) => r.r === 2)?.cells.find((c) => c.ref === 'C2');
  check(
    'the date cell points at a style, and that style is a date format',
    !!dateCell?.style && new RegExp(`<xf numFmtId="14"`).test(styles),
    `s="${dateCell?.style}"`,
  );
  check(
    'a custom format travels as its own numFmt',
    /<numFmt numFmtId="16[4-9]" formatCode="#,##0.00"\/>/.test(styles),
    styles.slice(styles.indexOf('<numFmts'), styles.indexOf('</numFmts>') + 10),
  );

  /* The formula's last result goes in as a plain number, and nothing pretends
     to be a formula — which is what the warning promised would happen. */
  check(
    'a formula arrives as the value it last worked out, not as a formula',
    sheetXml.includes('<v>2469</v>') && !sheetXml.includes('<f>'),
    sheetXml.slice(sheetXml.indexOf('<row r="3"'), sheetXml.indexOf('<row r="3"') + 90),
  );

  check(
    'the merge is carried into the new file',
    sheetXml.includes('<mergeCell ref="A3:B3"/>'),
    sheetXml.slice(sheetXml.indexOf('<mergeCells')),
  );
  check('and the sheet keeps its name', strFromU8(archive['xl/workbook.xml']).includes('name="List1"'));
}

{
  /* An edit made in the grid is what actually reaches the new file — the
     point of the whole exercise. */
  const edited = readXls(makeXls());
  edited.sheets[0].cells.set('1,1', { text: '2000', kind: 'number', raw: 2000, fmt: '#,##0.00' });
  const sheetXml = strFromU8(unzipSync(buildXlsx(edited.sheets))['xl/worksheets/sheet1.xml']);
  check(
    'a retyped value is what the converted file holds',
    sheetXml.includes('<v>2000</v>') && !sheetXml.includes('<v>1234.5</v>'),
    sheetXml.slice(sheetXml.indexOf('<row r="2"'), sheetXml.indexOf('<row r="2"') + 160),
  );
}

{
  /*
   * A number format with quotes in it — `#,##0.00 "EUR"`, which is what every
   * Croatian price list is written in. The quotes go into an XML attribute,
   * and unescaped they close it early: the workbook then does not open at
   * all. Found by converting a real till report and handing it to Excel,
   * which refused it; the hand-built fixture had no such format to catch it.
   */
  const quoted = readXls(makeXls());
  quoted.sheets[0].cells.set('1,1', {
    text: '1.245,30 EUR',
    kind: 'number',
    raw: 1245.3,
    fmt: '[$-01041a]#,##0.00 "EUR"',
  });
  quoted.sheets[0].name = 'Promet "lipanj"';
  const archive = unzipSync(buildXlsx(quoted.sheets));
  const styles = strFromU8(archive['xl/styles.xml']);
  const workbookXml = strFromU8(archive['xl/workbook.xml']);

  check(
    'a number format containing quotes does not break its attribute',
    styles.includes('&quot;EUR&quot;') && !/formatCode="[^"]*"EUR"/.test(styles),
    styles.slice(styles.indexOf('<numFmts'), styles.indexOf('</numFmts>')),
  );
  check(
    'and neither does a sheet name containing them',
    workbookXml.includes('&quot;lipanj&quot;'),
    /name="[^"]*"/.exec(workbookXml)?.[0],
  );
}

check('the suggested name swaps the extension', convertedName('Promet 2025.xls') === 'Promet 2025.xlsx');
check('whatever its case', convertedName('CJENIK.XLS') === 'CJENIK.xlsx', convertedName('CJENIK.XLS'));

{
  /* Sheet names Excel refuses make a file unopenable rather than imperfect. */
  const awkward = readXls(makeXls());
  awkward.sheets[0].name = 'Promet/2025: [ožujak]';
  const workbookXml = strFromU8(unzipSync(buildXlsx(awkward.sheets))['xl/workbook.xml']);
  const written = /name="([^"]*)"/.exec(workbookXml)?.[1] ?? '';
  check(
    'a sheet name Excel forbids is made legal rather than passed through',
    written.length > 0 && !/[\\/?*[\]:]/.test(written),
    written,
  );
}

/* ── links ───────────────────────────────────────────────────────────── */

/*
 * An HLINK record for each kind Excel and LibreOffice write, as each writes it:
 * read from the two files they made of one workbook (card 726). Excel puts a
 * `mailto:` in a moniker meant for files; LibreOffice in one meant for addresses.
 */
{
  const { u32, string, guid, urlMoniker, fileMoniker, hlink, label, hyperlink } = xlsRecords;
  const SHOP = 'https://example.com/dio?a=1&b=2';
  const words = ['trgovina', 'sa sidrom', 'pošta', 'račun', 'unc', 'isti list', 'list', '', 'okvir', 'kratko', 'nepoznato', 'raspon', 'previše', 'obično', 'ime'];
  const records = [
    ...words.map((text, i) => (text ? label(10 + i, 0, text) : null)).filter(Boolean),
    label(21, 1, 'raspon b'),
    ...hyperlink(17, 0, 'https://example.com/formula', 'iz formule'),
    // CONCATENATE of two strings is no link, whatever the first of them says.
    ...hyperlink(23, 0, 'https://example.com/spojeno', 'obično', 336),
    hlink([10, 10], [0, 0], 0x17, string('trgovina'), urlMoniker(SHOP)),
    hlink([11, 11], [0, 0], 0x1f, string('sa sidrom'), urlMoniker('https://example.com/stranica'), string('odjeljak')),
    hlink([12, 12], [0, 0], 0x15, string('pošta'), fileMoniker(0, 'mailto:ana@example.com')),
    hlink([13, 13], [0, 0], 0x01, fileMoniker(1, 'racun.xlsx', 'račun.xlsx')),
    hlink([14, 14], [0, 0], 0x117, string('unc'), string('\\\\server\\a.xlsx')),
    hlink([15, 15], [0, 0], 0x1c, string('isti list'), string('B1')),
    hlink([16, 16], [0, 0], 0x08, string("'List1'!A1")),
    // Over the formula's cell, which leads where the formula says.
    hlink([17, 17], [0, 0], 0x03, urlMoniker(SHOP)),
    hlink([18, 18], [0, 0], 0x83, string('_blank'), urlMoniker('https://example.com/okvir')),
    // Longer than its record, and a moniker of a kind nobody can measure.
    hlink([19, 19], [0, 0], 0x03, urlMoniker(SHOP, 4000)),
    // What it holds could be read as anything: here, as the place after it.
    hlink([20, 20], [0, 0], 0x0b, guid('0903000000000000c000000000000046'), string('A1')),
    hlink([21, 21], [0, 1], 0x03, urlMoniker('https://example.com/raspon')),
    hlink([22, 22], [0, 0], 0x08, u32(0xffffffff)),
    hlink([24, 24], [0, 0], 0x08, string('NekoIme')),
    // Past the last column there is nothing to count.
    hlink([0, 65535], [200, 255], 0x03, urlMoniker(SHOP)),
  ];
  const book = readXls(makeXls({ sheetRecords: records }));
  const links = book.sheets[0].links ?? new Map();
  const got = [...links].map(([key, link]) => `${key} ${link.url ?? JSON.stringify(link.place)}`).sort().join(' | ');
  const want = [
    `10,0 ${SHOP}`,
    '11,0 https://example.com/stranica#odjeljak',
    '12,0 mailto:ana@example.com',
    '13,0 ../račun.xlsx',
    '14,0 \\\\server\\a.xlsx',
    '15,0 {"sheet":null,"row":0,"col":1}',
    '16,0 {"sheet":"List1","row":0,"col":0}',
    '17,0 https://example.com/formula',
    '18,0 https://example.com/okvir',
    '21,0 https://example.com/raspon',
    '21,1 https://example.com/raspon',
  ].sort().join(' | ');
  check('every link of an .xls is read, as Excel and LibreOffice write them', got === want, got);
  check('and nothing more is said of the file for them', book.notes.every((note) => !/link/.test(note)), book.notes.join(' '));

  const sheetOnly = readXls(makeXls({ sheetRecords: [label(10, 0, 'x'), hlink([10, 10], [0, 0], 0x03, urlMoniker(SHOP))] }));
  check('a file without one is read as before', readXls(makeXls()).sheets[0].links === undefined && sheetOnly.sheets[0].links?.size === 1);

  book.sheets[0].name = 'Ana: list';
  links.set('23,0', { place: { sheet: 'Ana: list', row: 4, col: 2 } });
  links.set('24,0', { url: 'https://example.com/\u0001\uffffx' });
  const archive = unzipSync(buildXlsx(book.sheets));
  const sheetXml = strFromU8(archive['xl/worksheets/sheet1.xml']);
  const rels = strFromU8(archive['xl/worksheets/_rels/sheet1.xml.rels'] ?? new Uint8Array());
  const target = (ref) => {
    const id = new RegExp(`<hyperlink ref="${ref}" r:id="([^"]+)"/>`).exec(sheetXml)?.[1];
    return id && new RegExp(`Id="${id}"[^>]*Target="([^"]*)" TargetMode="External"`).exec(rels)?.[1];
  };
  check(
    'a converted .xls keeps its links',
    target('A11') === SHOP.replace('&', '&amp;') && target('A12') === 'https://example.com/stranica#odjeljak' && target('B22') === 'https://example.com/raspon',
    `${target('A11')} ${target('A12')} ${target('B22')}`,
  );
  /* A path to a share leads Excel to send who is asking, and the new file has no mark
     of where it came from (the review of card 726). What this program does not open
     is not written, and the person is told so before the save. */
  check(
    'but not those this program does not open itself, and that is said',
    !/ref="A1[345]"/.test(sheetXml) && !/mailto|server|ra.un/.test(rels) && book.convert.losses.some((loss) => /e-mail/.test(loss)),
    `${sheetXml.match(/ref="A1[345]"/g)} ${book.convert.losses.join(' | ')}`,
  );
  check('one address is one relationship, however many cells lead there', (rels.match(/raspon/g) ?? []).length === 1);
  check(
    'a place by the name its sheet is written under',
    sheetXml.includes(`<hyperlink ref="A16" location="B1"/>`) && sheetXml.includes(`<hyperlink ref="A24" location="'Ana  list'!C5"/>`),
    sheetXml.slice(sheetXml.indexOf('<hyperlinks>')),
  );
  check('an address goes in as it is opened, with nothing XML has no place for', target('A25') === 'https://example.com/%01%EF%BF%BFx', target('A25'));

  const names = (all) => [...strFromU8(unzipSync(buildXlsx(all.map((name) => ({ ...book.sheets[0], name }))))['xl/workbook.xml']).matchAll(/name="([^"]*)"/g)].map((m) => m[1]);
  const written = names(['A\u0001', 'A', '\u0001\u0002']).join('|');
  check('sheet names are cleaned before they are made unique', written === 'A|A 2|Sheet3', written);
  const long = names(['a'.repeat(27) + '\u{1F600}bb', 'a'.repeat(27) + '\u{1F600}bb', 'a'.repeat(27) + ' 2']);
  check('and numbered ones are each another, a letter cut in half and all', new Set(long).size === 3, long.join('|'));

  /* A place leads to the first sheet of its name, whatever the case, as a click does. */
  const two = [{ ...book.sheets[0], name: 'S' }, { ...book.sheets[0], name: 's', links: new Map([['0,0', { place: { sheet: 's', row: 0, col: 0 } }]]) }];
  const placed = /<hyperlink ref="A1" location="([^"]*)"/.exec(strFromU8(unzipSync(buildXlsx(two))['xl/worksheets/sheet2.xml']))?.[1];
  check('a place is written to the sheet a click would go to', placed === "'S'!A1", placed);
}

{
  /* Excel keeps 65,530 links on a sheet; one range can lie over more cells than that. */
  const { label, hlink, string } = xlsRecords;
  const book = readXls(makeXls({ sheetRecords: [label(999, 69, 'kut'), hlink([0, 999], [0, 69], 0x08, string('A1'))] }));
  const sheetXml = strFromU8(unzipSync(buildXlsx(book.sheets))['xl/worksheets/sheet1.xml']);
  const count = (sheetXml.match(/<hyperlink /g) ?? []).length;
  check(
    'a converted sheet has no more links than Excel allows, and that is said',
    book.sheets[0].links?.size === 70_000 && count === 65_530 && book.convert.losses.some((loss) => /65,530/.test(loss)),
    `${book.sheets[0].links?.size} read, ${count} written`,
  );
}

/* ── one sheet named many times ──────────────────────────────────────── */

{
  /* Every sheet record read in full, also where they all point at one sheet: 400 of
     them on one sheet of 20,000 cells took a gigabyte (card 731). */
  const { label } = xlsRecords;
  const cells = Array.from({ length: 300 }, (_, i) => label(10 + i, 0, `red ${i}`));
  const began = Date.now();
  const book = readXls(makeXls({ sheetCopies: 300, sheetRecords: cells }));
  const took = Date.now() - began;
  check('a sheet named three hundred times is read once', book.sheets.length === 1 && book.sheets[0].cells.get('309,0')?.text === 'red 299', `${book.sheets.length} sheets, ${took} ms`);
  // Each named at another of its own records: every one of them is the rest of the sheet again.
  const each = readXls(makeXls({ sheetCopies: 300, everyRecord: true, sheetRecords: cells }));
  const all = each.sheets.reduce((n, sheet) => n + sheet.cells.size, 0);
  check('and one named at each of its records is read once as well', each.sheets.length === 1 && all === book.sheets[0].cells.size, `${each.sheets.length} sheets, ${all} cells`);
  /* A sheet within a sheet within a sheet, each named, the innermost first: each that
     began outside one already read would read it all again. */
  const BOF = [0x0809, [0x00, 0x06, 0x10, 0x00, ...new Array(12).fill(0)]];
  const nested = readXls(makeXls({ sheetCopies: 512, everyRecord: 'backwards', sheetRecords: [...Array(100).fill(BOF), ...cells, ...Array(100).fill([0x000a, []])] }));
  const inAll = nested.sheets.reduce((n, sheet) => n + sheet.cells.size, 0);
  check('and so is one with sheets inside it, named from the inside out', inAll === book.sheets[0].cells.size, `${nested.sheets.length} sheets, ${inAll} cells`);
}

/* ── what a file says it holds, against what it does (card 731) ──────── */

{
  const { Cfb } = await import(pathToFileURL(resolve(ROOT, 'packages/editor-office/src/cfb.ts')).href);
  const u16 = (n) => [n & 0xff, (n >> 8) & 0xff];

  /* A MERGECELLS record of six bytes that says 65,535: half a megabyte of them took
     the whole of the memory, and nothing could catch that. */
  const said = readXls(makeXls({ sheetRecords: [[0x00e5, [...u16(0xffff), ...u16(5), ...u16(5), ...u16(0), ...u16(1)]]] }));
  check('a merge record holds as many merges as it has room for, whatever it says', said.sheets[0].merges.length === 2, `${said.sheets[0].merges.length} merges`);

  const used = () => process.memoryUsage().arrayBuffers;
  const attempt = (bytes) => {
    const before = used();
    let error = '';
    let length = 0;
    try {
      length = new Cfb(bytes).stream('Workbook')?.length ?? 0;
    } catch (e) {
      error = e.message;
    }
    return { grew: Math.round((used() - before) / 1e6), error, length };
  };
  const directory = 512 * 2;
  const fat = 512;

  /* Sectors past the end of the file, and a stream that says it is a megabyte. */
  const sparse = makeXls();
  const view = new DataView(sparse.buffer);
  view.setUint32(fat + 9 * 4, 10, true);
  for (let i = 10; i < 127; i++) view.setUint32(fat + i * 4, i + 1, true);
  view.setUint32(fat + 127 * 4, 0xfffffffe, true);
  view.setUint32(directory + 128 + 120, 1_000_000, true);
  const far = attempt(sparse);
  check('a stream ends where the file does, whatever its chain and its size say', far.length <= sparse.length, JSON.stringify(far));

  /* The same through the mini stream: a cutoff above the stream's size sent it there,
     and a stream came out as long as its entry said. */
  const mini = makeXls();
  const miniView = new DataView(mini.buffer);
  miniView.setUint32(56, 0xffffffff, true);
  miniView.setUint32(directory + 128 + 120, 1_000_000, true);
  const small = attempt(mini);
  check('and so does one that would come out of the mini stream', small.length <= mini.length, JSON.stringify(small));

  /* A DIFAT sector that names itself: each time round, its sectors went into the FAT again. */
  const looped = makeXls();
  const loop = new DataView(looped.buffer);
  loop.setUint32(68, 2, true);
  loop.setUint32(3 * 512 + 508, 2, true);
  const round = attempt(looped);
  check('a DIFAT that names itself is read once', round.grew < 32, JSON.stringify(round));

  const odd = makeXls();
  new DataView(odd.buffer).setUint16(30, 16, true);
  let refused = '';
  try {
    readXls(odd);
  } catch (e) {
    refused = e.message;
  }
  check('sectors of a size the format has not are no compound file', /not a valid Office file|nije valjana/i.test(refused), refused);
}

const failed = checks.filter((c) => !c.passed);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
process.exit(failed.length === 0 ? 0 : 1);
