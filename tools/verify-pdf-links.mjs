/**
 * The links of a PDF lead somewhere, and only where they may.
 *
 * A link in a PDF is an annotation and not paint: pdf.js draws the blue word and
 * nothing that can be clicked. The document below holds every kind that matters —
 * one to the web, one to the web without encryption, one that is script, one to a
 * named place and one to a place given in full — and each is clicked with a real
 * mouse, at the spot the file says it is.
 *
 * `window.open`, which is how the browser build opens a link, is replaced by a
 * list, so nothing leaves the machine. On the desktop a click on any `https` link
 * goes through Rust, which `verify-desktop-links.mjs` is about.
 *
 * The rest is what the independent review made of it: a name in front of the
 * host, a link the file hides, an address too long to be one, text marked across
 * a link — and a destination whose page tree runs in a circle, which one click
 * turned into a window that never came back.
 *
 * And one thing beside the links, because it is the same layer over the page:
 * the invisible text is measured in one go. Measured and stretched piece by
 * piece, it made the browser lay the page out once per word, and a document of
 * 36 pages stood still for up to three seconds at a time. Asked by order and not
 * by the clock, which a busy runner would fail.
 *
 *   node tools/verify-pdf-links.mjs [--url http://localhost:5273]
 */

import { chromium } from 'playwright';
import { PDFDocument, PDFName, PDFString, StandardFonts } from 'pdf-lib';

const args = process.argv.slice(2);
const url = args.includes('--url') ? args[args.indexOf('--url') + 1] : 'http://localhost:5273';

const checks = [];
function check(name, passed, detail = '') {
  checks.push({ name, passed, detail });
  console.log(`[${passed ? '  ok  ' : ' FAIL '}] ${name}${detail ? `  — ${detail}` : ''}`);
}

const HTTPS = 'https://example.com/proizvod?a=1&b=2';
const HTTP = 'http://example.com/staro';
/** Leads to example.org, and is written to be read as github.com. */
const DISGUISED = 'https://github.com@example.org/';
/** How far up page 3 the place both inner links lead to is, in points. */
const TARGET_Y = 300;

async function makeLinkedPdf() {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const pages = [0, 1, 2].map(() => pdf.addPage([400, 600]));
  const { context } = pdf;
  const uri = (value) => ({ A: { Type: 'Action', S: 'URI', URI: PDFString.of(value) } });
  const there = [pages[2].ref, 'XYZ', 0, TARGET_Y, null];

  /* A page outside the tree, whose parents are each other's. Each is listed among
     the other's children: pdf.js gives up at once on a child its parent does not
     know, and then there is no circle to run in. */
  const [one, two, lost] = [context.nextRef(), context.nextRef(), context.nextRef()];
  context.assign(one, context.obj({ Type: 'Pages', Parent: two, Kids: [lost, two], Count: 1 }));
  context.assign(two, context.obj({ Type: 'Pages', Parent: one, Kids: [one], Count: 1 }));
  context.assign(lost, context.obj({ Type: 'Page', Parent: one, MediaBox: [0, 0, 10, 10] }));

  const links = [
    ['secure', 500, uri(HTTPS)],
    ['plain', 450, uri(HTTP)],
    ['script', 400, uri('javascript:window.__ran=true')],
    ['named', 350, { Dest: PDFString.of('poglavlje') }],
    ['explicit', 300, { Dest: there }],
    ['user', 250, uri(DISGUISED)],
    ['hidden', 200, { ...uri('https://example.com/skriveno'), F: 2 }],
    ['circle', 150, { Dest: [lost, 'XYZ', 0, 0, null] }],
    ['long', 100, uri(`https://example.com/${'a'.repeat(5000)}`)],
  ];
  const refs = links.map(([word, y, rest]) => {
    pages[0].drawText(word, { x: 50, y, size: 20, font });
    return context.register(
      context.obj({ Type: 'Annot', Subtype: 'Link', Rect: [50, y - 5, 150, y + 20], Border: [0, 0, 0], ...rest }),
    );
  });
  pages[0].node.set(PDFName.of('Annots'), context.obj(refs));
  pages[2].drawText('the place', { x: 50, y: TARGET_Y - 20, size: 20, font });

  const names = context.obj({ Names: [PDFString.of('poglavlje'), there] });
  pdf.catalog.set(PDFName.of('Names'), context.obj({ Dests: context.register(names) }));
  return pdf.save();
}

/**
 * The same circle, reached by a form: a field whose widget says it is on the lost page.
 * pdf.js asks which page that is while it reads the page's annotations, before anything
 * is drawn, and asked it round the circle for ever (card 719).
 */
async function makeCircularForm() {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const page = pdf.addPage([400, 600]);
  page.drawText('obrazac', { x: 50, y: 500, size: 20, font });
  const { context } = pdf;
  const [one, two, lost] = [context.nextRef(), context.nextRef(), context.nextRef()];
  context.assign(one, context.obj({ Type: 'Pages', Parent: two, Kids: [lost, two], Count: 1 }));
  context.assign(two, context.obj({ Type: 'Pages', Parent: one, Kids: [one], Count: 1 }));
  context.assign(lost, context.obj({ Type: 'Page', Parent: one, MediaBox: [0, 0, 10, 10] }));
  const field = context.register(
    context.obj({ Type: 'Annot', Subtype: 'Widget', FT: 'Tx', T: PDFString.of('ime'), Rect: [50, 400, 250, 430], P: lost }),
  );
  page.node.set(PDFName.of('Annots'), context.obj([field]));
  pdf.catalog.set(PDFName.of('AcroForm'), context.obj({ Fields: [field] }));
  return pdf.save();
}

const browser = await chromium.launch();
const errors = [];
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.addInitScript(() => {
    window.__opened = [];
    window.__measured = 0;
    window.__measuredLate = 0;
    const measure = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function () {
      if (this.parentElement?.classList.contains('ul-pdf-text')) {
        window.__measured += 1;
        if (this.parentElement.querySelector('span[style*="transform"]')) window.__measuredLate += 1;
      }
      return measure.call(this);
    };
    window.open = (address) => {
      window.__opened.push(String(address));
      return null;
    };
  });
  await page.goto(url);
  await page.waitForSelector('.welcome', { timeout: 30_000 });

  await page.evaluate((bytes) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([new Uint8Array(bytes)], 'linkovi.pdf'));
    window.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }));
  }, [...(await makeLinkedPdf())]);
  await page.waitForSelector('.ul-pdf-page[data-rendered="true"]', { timeout: 20_000 });
  const home = page.url();
  const layer = await page.evaluate(() => ({ measured: window.__measured, late: window.__measuredLate }));
  check('the text over the page is measured before any of it is stretched', layer.measured >= 5 && layer.late === 0, JSON.stringify(layer));
  const opened = () => page.evaluate(() => window.__opened);

  /** A click at the place on page 1 the file says: PDF points, from the bottom. */
  const clickAt = async (y) => {
    /* Scrolled so the link stands in the window: at this size the page is taller
       than it, and a click below the edge is a click on nothing. */
    await page.locator('.ul-pdf-scroll').evaluate((el, up) => {
      const first = el.querySelector('.ul-pdf-page');
      const top = first.offsetTop + (600 - up) * (first.offsetWidth / 400) - el.clientHeight / 2;
      el.scrollTo({ top: Math.max(0, top), behavior: 'instant' });
    }, y);
    await page.waitForTimeout(400);
    const box = await page.locator('.ul-pdf-page').first().boundingBox();
    const scale = box.width / 400;
    await page.mouse.click(box.x + 100 * scale, box.y + (600 - y - 7) * scale);
    await page.waitForTimeout(300);
  };
  /** Where the place on page 3 stands, from the top of what is on the screen. */
  const placeFromTop = async () => {
    await page.waitForTimeout(1200);
    return page.evaluate((y) => {
      const scroll = document.querySelector('.ul-pdf-scroll').getBoundingClientRect();
      const third = document.querySelectorAll('.ul-pdf-page')[2].getBoundingClientRect();
      return Math.round(third.top + (600 - y) * (third.width / 400) - scroll.top);
    }, TARGET_Y);
  };
  const arrived = (top) => top >= 0 && top <= 60;

  await page.locator('[title="Fit width"]').click();
  await page.waitForTimeout(800);

  await clickAt(500);
  check('an https link opens, as the file wrote it', JSON.stringify(await opened()) === JSON.stringify([HTTPS]), JSON.stringify(await opened()));

  await clickAt(450);
  const said = await page.locator('.toast').allInnerTexts();
  check('an http link is not opened', (await opened()).length === 1);
  check('and the address is said instead', said.some((text) => text.includes(HTTP)), said.join(' | '));

  await clickAt(400);
  const ran = await page.evaluate(() => window.__ran === true);
  check('a link that is script is not a link at all', !ran && (await opened()).length === 1 && (await page.locator('.ul-pdf-page').first().locator('.ul-pdf-link').count()) === 6);

  await clickAt(350);
  const named = await placeFromTop();
  check('a link to a named place goes to that place, not only to its page', arrived(named), `${named} px from the top`);

  await clickAt(300);
  const explicit = await placeFromTop();
  check('and so does one that gives the place in full', arrived(explicit), `${explicit} px from the top`);

  await clickAt(250);
  const disguised = (await page.locator('.toast').allInnerTexts()).find((text) => text.includes('example.org')) ?? '';
  check('an address with a name in front of its host is not opened', (await opened()).length === 1);
  check('and the site it really leads to is said first', disguised.includes('leads to example.org'), disguised.split('\n')[0]);

  await clickAt(200);
  await clickAt(100);
  check('a link the file hides is not there, nor one too long to be an address', (await opened()).length === 1);

  await clickAt(150);
  const lost = await page
    .locator('.toast', { hasText: 'is not in the document' })
    .waitFor({ timeout: 5_000 })
    .then(() => true)
    .catch(() => false);
  check('a place whose page tree runs in a circle is answered at once', lost);
  await clickAt(350);
  const after = await placeFromTop();
  check('and the document still answers after it', arrived(after), `${after} px from the top`);

  /* Marking text, which starts and ends on the link. */
  await clickAt(600);
  {
    const box = await page.locator('.ul-pdf-page').first().locator('a.ul-pdf-link').first().boundingBox();
    const y = box.y + box.height / 2;
    await page.mouse.move(box.x + 10, y);
    await page.mouse.down();
    await page.mouse.move(box.x + 80, y, { steps: 5 });
    await page.mouse.up();
    await page.waitForTimeout(300);
    check('a press dragged across a link does not follow it', (await opened()).length === 1);
    await page.mouse.dblclick(box.x + 40, y);
    await page.waitForTimeout(300);
    check('and a double click follows it once', (await opened()).length === 2);
    await page.evaluate(() => window.__opened.pop());
  }

  /* Another size: the rectangles have to have moved with the page. */
  await page.locator('[title^="Zoom out"]').first().click();
  await page.locator('[title^="Zoom out"]').first().click();
  await page.waitForTimeout(1000);
  await clickAt(500);
  check('after a zoom the link is still where its word is', (await opened()).length === 2);

  /* While reading, which is where people follow links. */
  await page.keyboard.press('Control+Shift+R');
  await page.waitForSelector('.reader', { timeout: 10_000 });
  await page.waitForTimeout(1000);
  await clickAt(500);
  check('a link works in the reading room too', (await opened()).length === 3);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(800);

  /* A tool in hand: the click is the tool's. */
  await page.locator('.ul-pdf-tool[title*="Note"]').click();
  await clickAt(500);
  check('with the note tool a click places a note and follows nothing', (await opened()).length === 3 && (await page.locator('.ul-pdf-note-popup').count()) === 1);

  /* The highlighter marks text under the links, with nothing of its own above
     them: only the rule about the tool keeps them quiet, and the keyboard too. */
  await page.locator('.ul-pdf-tool[title*="Highlight"]').click();
  await clickAt(500);
  const reachable = await page.locator('a.ul-pdf-link').first().evaluate((el) => {
    el.focus();
    return document.activeElement === el;
  });
  check('with the highlighter neither the pointer nor the keyboard reaches a link', (await opened()).length === 3 && !reachable);

  /* A form whose field names a page in a circle: drawn, and the window still answers. */
  await page.evaluate((bytes) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([new Uint8Array(bytes)], 'obrazac.pdf'));
    window.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }));
  }, [...(await makeCircularForm())]);
  const drawn = await page
    .locator('.ul-pdf-page[data-rendered="true"]:visible')
    .first()
    .waitFor({ timeout: 15_000 })
    .then(() => true)
    .catch(() => false);
  const words = drawn ? await page.locator('.ul-pdf-page:visible .ul-pdf-text').first().innerText().catch(() => '') : '';
  check('a form whose field names a page in a circle is drawn', drawn && words.includes('obrazac'), words.slice(0, 40) || 'not drawn in 15 s');

  check('the window is still the application', page.url() === home, page.url());
  check('no error in the page', errors.length === 0, errors.join(' | '));
} catch (err) {
  check('the check ran to the end', false, err?.message ?? String(err));
} finally {
  await browser.close();
}

const failed = checks.filter((c) => !c.passed).length;
console.log(`\n${checks.length - failed}/${checks.length} checks passed`);
process.exit(failed ? 1 : 0);
