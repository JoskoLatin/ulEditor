/**
 * Pages taken out of a PDF go out as they are on screen.
 *
 * The file itself is checked in `verify-pdf-pages.mjs`. This is about the button:
 * it used to take the pages from the file as it was opened, so a line the person
 * had erased — and seen gone — was back in the file they then sent.
 *
 * Done with a real mouse in the real interface; only the window that asks where to
 * save is replaced, by one that keeps what is written.
 *
 *   node tools/verify-pdf-extract.mjs [--url http://localhost:5273]
 */

import { chromium } from 'playwright';
import { PDFDocument, StandardFonts, decodePDFRawStream, PDFRawStream } from 'pdf-lib';

const args = process.argv.slice(2);
const url = args.includes('--url') ? args[args.indexOf('--url') + 1] : 'http://localhost:5273';

const checks = [];
function check(name, passed, detail = '') {
  checks.push({ name, passed, detail });
  console.log(`[${passed ? '  ok  ' : ' FAIL '}] ${name}${detail ? `  — ${detail}` : ''}`);
}

async function makePdf() {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  for (const words of [['ostaje', 'TAJNA'], ['DRUGA']]) {
    const page = pdf.addPage([400, 600]);
    words.forEach((word, i) => page.drawText(word, { x: 50, y: 500 - i * 100, size: 20, font }));
  }
  return pdf.save();
}

/** Every stream of the file, unpacked; text is written as hex by pdf-lib. */
async function holds(bytes, word) {
  const pdf = await PDFDocument.load(bytes);
  const hex = Buffer.from(word, 'latin1').toString('hex').toLowerCase();
  return pdf.context.enumerateIndirectObjects().some(([, object]) => {
    if (!(object instanceof PDFRawStream)) return false;
    try {
      return Buffer.from(decodePDFRawStream(object).decode()).toString('latin1').toLowerCase().includes(hex);
    } catch {
      return false;
    }
  });
}

const browser = await chromium.launch();
const errors = [];
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.addInitScript(() => {
    window.__written = [];
    window.showSaveFilePicker = async ({ suggestedName }) => ({
      kind: 'file',
      name: suggestedName,
      queryPermission: async () => 'granted',
      requestPermission: async () => 'granted',
      getFile: async () => new File([], suggestedName),
      createWritable: async () => {
        const parts = [];
        return {
          write: async (part) => void parts.push(part),
          close: async () => void window.__written.push([...new Uint8Array(await new Blob(parts).arrayBuffer())]),
          abort: async () => {},
        };
      },
    });
  });
  await page.goto(url);
  await page.waitForSelector('.welcome', { timeout: 30_000 });
  await page.evaluate((bytes) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([new Uint8Array(bytes)], 'ugovor.pdf'));
    window.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }));
  }, [...(await makePdf())]);
  await page.waitForSelector('.ul-pdf-page[data-rendered="true"]', { timeout: 20_000 });

  await page.locator('.ul-pdf-toolbar [title^="Erase text"]').click();
  const sheet = await page.locator('.ul-pdf-page').first().boundingBox();
  const scale = sheet.width / 400;
  const spot = (x, y) => [sheet.x + x * scale, sheet.y + (600 - y) * scale];
  await page.mouse.move(...spot(40, 425));
  await page.mouse.down();
  await page.mouse.move(...spot(200, 390), { steps: 6 });
  await page.mouse.up();
  await page.waitForSelector('.ul-pdf-redaction', { timeout: 10_000 });

  if (!(await page.locator('.ul-pdf-rail-extract').isVisible())) {
    await page.locator('.ul-pdf-toolbar .ul-pdf-btn').first().click();
  }
  await page.locator('.ul-pdf-rail-extract input').fill('1');
  await page.locator('.ul-pdf-rail-extract button').click();
  await page.waitForFunction(() => window.__written.length > 0, null, { timeout: 20_000 });

  const [written] = await page.evaluate(() => window.__written);
  const bytes = Uint8Array.from(written);
  check('one page was asked for and one was written', (await PDFDocument.load(bytes)).getPageCount() === 1);
  check('with the line that stays', await holds(bytes, 'ostaje'));
  check('without the one that was erased', !(await holds(bytes, 'TAJNA')));
  check('and without the other page', !(await holds(bytes, 'DRUGA')));
  check('nothing broke on the way', errors.length === 0, errors.join(' | '));
} finally {
  await browser.close();
}

const failed = checks.filter((c) => !c.passed);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
process.exit(failed.length === 0 ? 0 : 1);
