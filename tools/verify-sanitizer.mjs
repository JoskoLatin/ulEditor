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
  await page.route('https://example.com/**', (route) => route.abort());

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
  const body = `<body><h1>Prije</h1>${[...FOREIGN, ...HOSTILE].join('\n')}<p>Poslije <strong>toga</strong>.</p></body>`;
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
      .evaluate((el) => [...el.querySelectorAll('style, [style], button, video, audio, img:not([src^="blob:"])')].map((one) => one.localName).join(' '));
    check('nor is there anything that is not of a book', foreign === '', foreign);
  }
  check('the page is where it was', page.url().startsWith(url), page.url());
} finally {
  await browser.close();
}

const failed = checks.filter((c) => !c.passed);
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
process.exit(failed.length === 0 ? 0 : 1);
