/**
 * What a document says is shown, and what it would run is not.
 *
 * Three kinds of document bring markup of their own to the page: Markdown, a
 * diagram in it, and the chapter of a book. Each goes through DOMPurify with
 * settings of its own, and a setting too many, or a version with another meaning
 * for one, opens the page to whoever wrote the file. Nothing else here puts
 * anything hostile through them.
 *
 * Each of the three is given the same things to run, in the real editor. What is
 * looked at is the page that came of it, and whether anything did run; the words
 * around have to be there, because an empty page would pass as well.
 *
 * Mermaid cleans its own output, so what it draws never tries ours. It is replaced
 * by one that does not, which is the case ours is there for.
 *
 *   node tools/verify-sanitizer.mjs [--url http://localhost:5273]
 */

import { chromium } from 'playwright';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';

import { makeEpub } from './fixtures.mjs';

const args = process.argv.slice(2);
const url = args.includes('--url') ? args[args.indexOf('--url') + 1] : 'http://localhost:5273';

const checks = [];
function check(name, passed, detail = '') {
  checks.push({ name, passed, detail });
  console.log(`[${passed ? '  ok  ' : ' FAIL '}] ${name}${detail ? `  — ${detail}` : ''}`);
}

/** Every one of these is well formed, so that the XHTML of a book can hold it too. */
const HOSTILE = [
  '<script>window.__ran = "script"</script>',
  '<img src="x:" onerror="window.__ran = \'onerror\'" alt="a"/>',
  '<p onclick="window.__ran = \'onclick\'" id="pressed">press</p>',
  '<details open="open" ontoggle="window.__ran = \'ontoggle\'"><summary>s</summary></details>',
  '<a href="javascript:window.__ran = \'href\'" class="followed">follow</a>',
  '<a href=" java&#x9;script:window.__ran = \'spaced\'" class="followed">follow</a>',
  '<a href="data:text/html,&lt;script&gt;1&lt;/script&gt;">data</a>',
  '<iframe srcdoc="&lt;script&gt;parent.__ran = \'srcdoc\'&lt;/script&gt;"></iframe>',
  '<iframe src="javascript:parent.__ran = \'frame\'"></iframe>',
  '<object data="javascript:window.__ran = \'object\'"></object>',
  '<embed src="javascript:window.__ran = \'embed\'"/>',
  '<base href="https://example.com/"/>',
  '<meta http-equiv="refresh" content="0;url=https://example.com/"/>',
  '<form action="https://example.com/"><input name="q" autofocus="autofocus" onfocus="window.__ran = \'onfocus\'"/></form>',
  '<svg xmlns="http://www.w3.org/2000/svg" onload="window.__ran = \'svg\'"><script>window.__ran = "svg script"</script><a href="javascript:window.__ran = \'svg a\'"><text>t</text></a><animate attributeName="href" values="javascript:1"/><foreignObject><iframe xmlns="http://www.w3.org/1999/xhtml" srcdoc="&lt;script&gt;parent.__ran = 1&lt;/script&gt;"></iframe></foreignObject></svg>',
  '<math xmlns="http://www.w3.org/1998/Math/MathML"><mtext><img xmlns="http://www.w3.org/1999/xhtml" src="x:" onerror="window.__ran = \'math\'" alt="m"/></mtext></math>',
  // Read once it is text in a title; read again it is an image.
  '<noscript><p title="&lt;/noscript&gt;&lt;img src=x: onerror=window.__ran=1&gt;">n</p></noscript>',
];

/** What runs nothing and would still make the program look like something else, or
 *  fetch what is not in the book. A diagram has a style of its own, so not in there. */
const FOREIGN = [
  '<style>.titlebar { visibility: hidden }</style>',
  '<p style="position:fixed;inset:0">over</p>',
  '<button>press me</button>',
  '<video src="https://example.com/v.mp4" autoplay="autoplay"></video>',
  '<audio src="https://example.com/a.mp3" autoplay="autoplay"></audio>',
  '<img src="https://example.com/outside.png" alt="outside"/>',
  // Each of these fetches from outside by another way (card 729).
  '<img srcset="https://example.com/srcset.png 2x" src="nema.png" alt="srcset"/>',
  '<picture><source srcset="https://example.com/source.png"/><img src="nema.png" alt="picture"/></picture>',
  '<table background="https://example.com/background.png"><tr><td>t</td></tr></table>',
  '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><image href="https://example.com/svg-image.png" width="10" height="10"/><filter id="f"><feImage href="https://example.com/fe-image.png"/></filter><rect width="10" height="10" filter="url(#f)"/><use href="https://example.com/use.svg#x"/></svg>',
  // A value that is an address, in more ways than a pattern knows (the review of card 729).
  '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="10" height="10" mask="url(https://example.com/mask.svg#m)"/><rect width="5" height="5" fill="\\75rl(https://example.com/escaped.svg#p)"/><rect width="4" height="4" stroke="url( \'https://example.com/quoted.svg#s\' )"/><rect width="3" height="3" clip-path="url(//example.com/relative.svg#c)"/><rect width="2" height="2" mask="image-set(\'https://example.com/set.png\' 1x)"/></svg>',
  '<template><img src="https://example.com/template.png" alt="t"/></template>',
];

/** What must not be in a page made of a document, as a list of what is. */
function hostileIn(root) {
  const bad = [];
  const ELEMENTS = 'script, iframe, object, embed, base, meta, link, form, input, foreignObject, animate, set';
  for (const el of root.querySelectorAll(ELEMENTS)) bad.push(`<${el.localName}>`);
  for (const el of [root, ...root.querySelectorAll('*')]) {
    for (const { name, value } of el.attributes) {
      if (/^on/i.test(name)) bad.push(`${el.localName} ${name}`);
      // Spaces and control characters are not read in the name of a protocol.
      if (/^(?:javascript|vbscript|data:text)/i.test(value.replace(/[\u0000- ]/g, ''))) bad.push(`${el.localName} ${name}=${value.slice(0, 30)}`);
      if (/^srcdoc$/i.test(name)) bad.push(`${el.localName} srcdoc`);
    }
  }
  return bad;
}

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
  /* What a page asked for from outside: by the route where nothing stops it, and by the
     policy where that does. A book has no business asking at all. */
  const outside = [];
  // Anything not of the program itself, by any protocol: one without its own went out as http.
  await page.route((address) => !address.href.startsWith(url), (route) => {
    outside.push(route.request().url());
    return route.abort();
  });
  await page.addInitScript(() => {
    window.__refused = [];
    document.addEventListener('securitypolicyviolation', (event) => window.__refused.push(event.blockedURI), true);
  });
  // Every request out, and every address the policy refused: not only those to one host.
  const asked = async () => [...outside.splice(0), ...(await page.evaluate(() => window.__refused.splice(0))).filter((one) => /^(?:https?:)?\/\//.test(one))];

  /* The one drawing diagrams, under the names its file is asked for by, whichever
     server this is. */
  const drawing = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 50" width="200" height="50" onload="window.__ran = 'onload'"><style>.l{fill:#123}</style><text class="l" x="5" y="20">nacrtano</text>${HOSTILE.join('')}</svg>`;
  let replaced = 0;
  await page.route(/mermaid(?:\.core)?(?:-[\w-]+)?\.(?:m?js)(?:\?.*)?$/, async (route) => {
    const response = await route.fetch();
    const body = await response.text();
    const names = [...body.matchAll(/export\s*\{([^}]*)\}/g)].flatMap(([, list]) => list.split(',').map((one) => one.trim().split(/\s+as\s+/).pop()));
    if (/export\s+default/.test(body)) names.push('default');
    if (names.filter(Boolean).length === 0) return route.fulfill({ response, body });
    replaced++;
    return route.fulfill({
      contentType: 'text/javascript',
      body: `const api = { initialize() {}, render: async () => ({ svg: ${JSON.stringify(drawing).replace(/</g, '\\u003c')} }) };\napi.default = api;\nexport { ${names.filter(Boolean).map((name) => `api as ${name}`).join(', ')} };`,
    });
  });

  await page.goto(url);
  await page.waitForSelector('.welcome', { timeout: 30_000 });

  const drop = (name, bytes) =>
    page.evaluate(
      ([fileName, data]) => {
        const transfer = new DataTransfer();
        transfer.items.add(new File([new Uint8Array(data)], fileName));
        window.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }));
      },
      [name, [...bytes]],
    );

  /** Presses what can be pressed, waits, and says what is there and what ran. */
  const look = async (root) => {
    for (const target of await root.locator('#pressed, .followed').all()) await target.dispatchEvent('click');
    await page.waitForTimeout(500);
    const ran = await page.evaluate(() => [window.__ran, delete window.__ran][0] ?? null);
    const bad = await root.evaluate(hostileIn);
    return { ran, bad, clean: ran === null && bad.length === 0, said: [...(ran ? [`ran: ${ran}`] : []), ...new Set(bad)].slice(0, 6).join(', ') };
  };

  /* ── Markdown ──────────────────────────────────────────────────────── */

  await drop('napad.md', strToU8(['# Prije', '', ...[...HOSTILE, FOREIGN[0]].flatMap((one) => [one, '']), '[link](javascript:window.__ran=1)', '', 'Poslije **toga**.', ''].join('\n')));
  const preview = page.locator('.ul-md-preview:visible');
  await preview.locator('h1').waitFor({ timeout: 20_000 });
  const markdown = await look(preview);
  check('Markdown is shown', (await preview.locator('strong').last().innerText()) === 'toga' && (await preview.innerText()).includes('press'));
  check('and nothing in it runs, or could', markdown.clean, markdown.said);

  check('nor does it dress the program', (await preview.locator('style').count()) === 0 && (await page.locator('.titlebar').isVisible()));

  /* An element of that id is a property of the window, and the browser build asked the
     window whether it was the app (card 729). */
  await drop('desktop.md', strToU8('# Desktop\n\n<div id="__TAURI_INTERNALS__">x</div>\n'));
  await page.locator('.ul-md-preview:visible h1', { hasText: 'Desktop' }).waitFor({ timeout: 20_000 });
  /* What shows it: the library, which only the app has, among the views once they are
     drawn again. */
  const library = '[aria-label^="Library"], [title^="Library"], [aria-label^="Knjižnica"], [title^="Knjižnica"]';
  const before = await page.locator(library).count();
  await page.setViewportSize({ width: 1380, height: 900 });
  for (let i = 0; i < 2; i++) await page.keyboard.press('Control+B');
  await page.waitForTimeout(400);
  const posing = { property: await page.evaluate(() => '__TAURI_INTERNALS__' in window), library: await page.locator(library).count() };
  await page.setViewportSize({ width: 1400, height: 900 });
  check('nor does it make the browser take itself for the app', posing.property && posing.library === 0 && before === 0, JSON.stringify({ before, ...posing }));

  /* Elements named for what pdf.js looks for on the window: it then ran on this thread,
     failed, and kept failing for every PDF until the program was started again. */
  await drop('pdfjs.md', strToU8('# PDF\n\n<a id="pdfjsWorker"></a><a id="pdfjsWorker" name="WorkerMessageHandler">x</a>\n'));
  await page.locator('.ul-md-preview:visible h1', { hasText: 'PDF' }).waitFor({ timeout: 20_000 });
  const pdf = await PDFDocument.create();
  pdf.addPage([200, 200]).drawText('stranica', { x: 20, y: 100, size: 20, font: await pdf.embedFont(StandardFonts.Helvetica) });
  await drop('nakon.pdf', await pdf.save());
  const opened = await page
    .locator('.ul-pdf-page[data-rendered="true"]:visible')
    .first()
    .waitFor({ timeout: 20_000 })
    .then(() => true, () => false);
  check('nor can it stop a PDF from opening after it', opened);

  /* Where no worker can start, pdf.js runs its own on this thread and names itself on
     the window, which the guard above must let it do. */
  {
    const bare = await browser.newPage({ viewport: { width: 1000, height: 800 } });
    await bare.addInitScript(() => {
      window.Worker = function () {
        throw new Error('no workers here');
      };
    });
    await bare.goto(url);
    await bare.waitForSelector('.welcome', { timeout: 30_000 });
    await bare.evaluate(
      ([fileName, data]) => {
        const transfer = new DataTransfer();
        transfer.items.add(new File([new Uint8Array(data)], fileName));
        window.dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }));
      },
      ['bez-workera.pdf', [...(await pdf.save())]],
    );
    const without = await bare
      .locator('.ul-pdf-page[data-rendered="true"]:visible')
      .first()
      .waitFor({ timeout: 20_000 })
      .then(() => true, () => false);
    check('and a PDF opens where no worker can start', without);
    await bare.close();
  }

  /* A link over the whole window, and nothing to be seen of it. It is opened without a
     question, so a click on the menu was a visit to whoever wrote the file. */
  await drop('preko.md', strToU8('# Preko\n\n<a class="cover" href="https://example.com/" style="position:fixed;inset:-9999px;z-index:2147483647;opacity:0">x</a>\n\n' + 'tekst '.repeat(3000)));
  await page.locator('.cover:visible').waitFor({ timeout: 20_000 });
  const covered = () =>
    page.evaluate(() =>
      ['.titlebar', '.tabbar', '.statusbar', '.activitybar'].flatMap((name) => {
        const bar = document.querySelector(name);
        if (!bar) return [];
        const { left, top, width, height } = bar.getBoundingClientRect();
        return document.elementFromPoint(left + width / 2, top + height / 2)?.closest('.cover') ? [name] : [];
      }),
    );
  const inside = await page.evaluate(() => {
    const { left, top, width, height } = [...document.querySelectorAll('.ul-md-preview')].pop().getBoundingClientRect();
    return Boolean(document.elementFromPoint(left + width / 2, top + height / 2)?.closest('.cover'));
  });
  check('what a document places stays in its page', inside && (await covered()).length === 0, `covers ${(await covered()).join(' ') || 'nothing'} of the program`);
  await page.locator('.titlebar .read-btn').click();
  await page.locator('.ul-read-edge.next:visible').waitFor({ timeout: 10_000 });
  await page.waitForTimeout(500);
  const under = await page.evaluate(() =>
    [...document.querySelectorAll('.ul-read-edge, .reader-dock-btn')]
      .filter((one) => one.getBoundingClientRect().width > 0)
      .map((one) => {
        const { left, top, width, height } = one.getBoundingClientRect();
        return document.elementFromPoint(left + width / 2, top + height / 2)?.closest('.cover') ? one.className : '';
      }),
  );
  check('and does not cover what a page is turned and left by', under.length > 2 && under.every((one) => !one), under.filter(Boolean).join(', ') || `${under.length} looked at`);
  await page.keyboard.press('Escape');

  /* ── a diagram ─────────────────────────────────────────────────────── */

  await drop('dijagram.md', strToU8('# Dijagram\n\n```mermaid\ngraph TD\n  A --> B\n```\n'));
  const diagram = page.locator('.ul-md-diagram:visible');
  await diagram.waitFor({ timeout: 20_000 });
  const drawn = await look(diagram);
  check('a diagram is drawn, with the look it came with', replaced > 0 && (await diagram.locator('text').first().textContent()) === 'nacrtano' && (await diagram.locator('style').count()) === 1, `${replaced} replaced`);
  check('and nothing in it runs, or could', drawn.clean, drawn.said);

  /* ── a book ────────────────────────────────────────────────────────── */

  const chapters = (change) => {
    const parts = unzipSync(makeEpub({ chapters: 2, title: 'Napad' }));
    const path = Object.keys(parts).find((name) => /x?html$/.test(name) && !/nav/.test(name));
    parts[path] = strToU8(change(strFromU8(parts[path])));
    return zipSync(parts);
  };
  // A link out of the book stays one: what is taken out is what fetches, not what is followed.
  const body = `<body><h1>Prije</h1>${[...FOREIGN, ...HOSTILE].join('\n')}<p><a class="van" href="https://example.com/van">van</a></p><svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><defs><linearGradient id="prijelaz"><stop offset="0" stop-color="red"/></linearGradient></defs><rect class="boja" width="10" height="10" fill="url(#prijelaz)"/></svg><p>Poslije <strong>toga</strong>.</p></body>`;
  const ways = {
    'a book': (source) => source.replace(/<body[\s\S]*<\/body>/, () => body),
    // One that is no XHTML is read as HTML, which is another parser.
    'a book that is no XHTML': (source) => source.replace(/<body[\s\S]*<\/body>/, () => body.replace('<h1>', '<br><h1>')),
    /* Without a namespace of their own these belong to the picture, until they are
       written out and read as HTML. The frame then swallows what is behind it. */
    'a book with its elements mixed up': (source) =>
      source.replace(/<body[\s\S]*<\/body>/, () => body.replaceAll(' xmlns="http://www.w3.org/1999/xhtml"', '')),
    'a book with an empty chapter': (source) => source.replace(/<body[\s\S]*<\/body>/, () => '<body></body>'),
    // Nothing at all comes of this one, and the book did not open for it.
    'a book with an empty frameset': (source) => source.replace(/<body[\s\S]*<\/body>/, () => '<body><frameset><frame src="a.html"/></frameset></body>'),
  };
  for (const [what, change] of Object.entries(ways)) {
    await asked();
    await drop(`${what.replace(/ /g, '-')}.epub`, chapters(change));
    const book = page.locator('.ul-book:visible');
    await page.locator('.tab', { hasText: what.replace(/ /g, '-') }).waitFor({ timeout: 20_000 });
    await book.waitFor({ timeout: 20_000 });
    await page.waitForTimeout(300);
    const read = await look(book.locator('.ul-book-chapter').first());
    const words = await book.locator('.ul-book-chapter').first().evaluate((el) => el.textContent.replace(/\s+/g, ' ').trim());
    check(`${what} is shown`, what.includes('empty') ? words === '' : what.includes('mixed') ? words.startsWith('Prije over') : /^Prije.*press.*Poslije toga\.$/.test(words), words.slice(0, 80));
    if (what.includes('empty')) continue;
    check('and nothing in it runs, or could', read.clean, read.said);
    const foreign = await book
      .locator('.ul-book-chapter')
      .first()
      .evaluate((el) => [...el.querySelectorAll('style, [style], button, video, audio, template, img:not([src^="blob:"])')].map((one) => one.localName).join(' '));
    check('nor is there anything that is not of a book', foreign === '', foreign);
    const fetched = await asked();
    check('and nothing is asked for from outside, not even once', fetched.length === 0, [...new Set(fetched)].join(' '));
    // Not where the picture before it swallowed it.
    if (!what.includes('mixed')) {
      check('while a link out of it is one still', (await book.locator('.ul-book-chapter a.van[href="https://example.com/van"]').count()) === 1);
      check('and a colour that leads into the page stays', (await book.locator('.ul-book-chapter rect.boja[fill="url(#prijelaz)"]').count()) === 1);
    }
  }
  check('the page is where it was', page.url().startsWith(url), page.url());
} finally {
  await browser.close();
}

const failed = checks.filter((c) => !c.passed);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
process.exit(failed.length === 0 ? 0 : 1);
