/**
 * Ctrl and the wheel zoom one thing at a time, **in the desktop application**.
 *
 * A PDF, a picture and a drawing zoom themselves; everywhere else the gesture is
 * the size of the interface. The two used to happen together: the editor
 * prevented the default, which stops the browser and not the event, and the
 * window's own listener then made the whole interface larger along with the page
 * — and remembered it for the next start.
 *
 * Only the desktop has that listener (`canZoom`), so a check in a browser would
 * pass whatever the code did. The interface is measured twice: by what is
 * written into the settings, and by `devicePixelRatio`, which is what the
 * webview really draws at.
 *
 * Windows only, like the other desktop checks.
 *
 *   node tools/verify-desktop-zoom.mjs
 */

import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openFromOutside, startDesktop, stopDesktop } from './desktop-session.mjs';
import { makeMultiPagePdf } from './fixtures.mjs';

const checks = [];
function check(name, passed, detail = '') {
  checks.push({ name, passed, detail });
  console.log(`[${passed ? '  ok  ' : ' FAIL '}] ${name}${detail ? `  — ${detail}` : ''}`);
}

const base = await mkdtemp(join(tmpdir(), 'ul-zoom-'));
const svg = (side) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${side}" height="${side}"><rect width="${side}" height="${side}" fill="#0c7079"/></svg>`;

let session;
try {
  session = await startDesktop({ port: 9352, identifier: 'org.uleditor.app.check' });
  const { page } = session;
  check('attached to the desktop application', true);

  /* A picture drawn in the page, so no binary fixture lives in the repository. */
  const png = await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 120;
    canvas.height = 120;
    canvas.getContext('2d').fillRect(0, 0, 120, 120);
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
    return [...new Uint8Array(await blob.arrayBuffer())];
  });

  const files = {
    pdf: join(base, 'stranice.pdf'),
    png: join(base, 'slika.png'),
    svg: join(base, 'crtez.svg'),
    ts: join(base, 'kod.ts'),
  };
  await writeFile(files.pdf, makeMultiPagePdf(3));
  await writeFile(files.png, Buffer.from(png));
  await writeFile(files.svg, svg(120));
  await writeFile(files.ts, 'export const x = 1;\n');

  const ui = () =>
    page.evaluate(() => ({
      stored: JSON.parse(localStorage.getItem('uleditor.settings') ?? '{}')['ui.zoom'] ?? 1,
      drawn: devicePixelRatio,
    }));

  /** One notch of the wheel over the middle of an element, with Ctrl held. */
  const wheelOver = async (locator, deltaY) => {
    const box = await locator.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.keyboard.down('Control');
    await page.mouse.wheel(0, deltaY);
    await page.keyboard.up('Control');
    await page.waitForTimeout(700);
  };

  for (const { what, file, stage, measured } of [
    { what: 'a PDF', file: files.pdf, stage: '.ul-pdf-scroll', measured: '.ul-pdf-page' },
    { what: 'a picture', file: files.png, stage: '.ul-img-stage', measured: '.ul-img-frame img' },
    { what: 'a drawing', file: files.svg, stage: '.ul-vec-stage', measured: '.ul-vec-frame' },
  ]) {
    await openFromOutside(page, [file]);
    const target = page.locator(measured).first();
    await target.waitFor({ timeout: 20_000 });
    await page.waitForTimeout(500);

    const width = () => target.evaluate((el) => Math.round(parseFloat(getComputedStyle(el).width)));
    const before = { ui: await ui(), width: await width() };
    await wheelOver(page.locator(stage).first(), -100);
    const after = { ui: await ui(), width: await width() };

    check(`Ctrl and the wheel over ${what} make it larger`, after.width > before.width, `${before.width} → ${after.width} px`);
    check(
      `and leave the window around ${what} as it was`,
      after.ui.stored === before.ui.stored && after.ui.drawn === before.ui.drawn,
      `${JSON.stringify(before.ui)} → ${JSON.stringify(after.ui)}`,
    );
  }

  /* The other half: where nothing zooms itself, the gesture is still ours. */
  await openFromOutside(page, [files.ts]);
  const code = page.locator('.mount[data-focused="true"] .cm-scroller');
  await code.waitFor({ timeout: 20_000 });
  const before = await ui();
  await wheelOver(code, -100);
  const larger = await ui();
  check(
    'over code, which has no zoom of its own, the interface grows',
    larger.stored > before.stored && larger.drawn > before.drawn,
    `${JSON.stringify(before)} → ${JSON.stringify(larger)}`,
  );
  await page.keyboard.press('Control+0');
  await page.waitForTimeout(700);
  const reset = await ui();
  check('and Ctrl+0 puts it back', reset.stored === 1 && reset.drawn === before.drawn, JSON.stringify(reset));
} catch (err) {
  check('the check ran to the end', false, err?.message ?? String(err));
} finally {
  await stopDesktop(session);
}

const failed = checks.filter((c) => !c.passed).length;
console.log(`\n${checks.length - failed}/${checks.length} checks passed`);
process.exit(failed > 0 ? 1 : 0);
