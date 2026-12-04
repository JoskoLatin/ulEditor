/**
 * A link somebody clicks opens at once, and one nobody clicked is asked about,
 * **in the desktop application**.
 *
 * The rule is in Rust and has its tests there (`Links::by_hand`). What they cannot
 * say is whether a real click looks like one to it: the first version asked Tauri
 * whether the window had the focus, every test passed, and a click of the mouse
 * still brought the question up. So this clicks with the real mouse
 * (`verify-desktop-link-click.ps1`), once the machine has been left alone for
 * eight seconds.
 *
 * **It opens https://example.com/ in the browser** — that is what is being asked.
 *
 * Windows only, and run by hand.
 *
 *   node tools/verify-desktop-link-click.mjs
 */

import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { checkCopies, pressDialog, startDesktop, stopDesktop } from './desktop-session.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const NOT_NOW = 1004;

const checks = [];
function check(name, passed, detail = '') {
  checks.push({ name, passed, detail });
  console.log(`[${passed ? '  ok  ' : ' FAIL '}] ${name}${detail ? `  — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* Under a check the core asks about every link, so that no other check depends on
   whether somebody is using the machine; this one brings its own hand. */
process.env.UL_LINKS_BY_HAND = '1';

let session;
try {
  session = await startDesktop({ port: 9355, identifier: 'org.uleditor.app.check' });
  const { page, profile } = session;
  const [copy] = checkCopies(profile);
  if (!copy) throw new Error('the program this check started was not found');

  const spot = await page.evaluate(() => {
    const link = document.createElement('a');
    link.textContent = 'a link in a document';
    link.style.cssText = 'position:fixed;left:300px;top:300px;width:300px;height:150px;background:#0c7079;z-index:9999';
    document.body.append(link);
    window.__clicks = 0;
    window.__answer = 'none yet';
    /* Asked of the core from here and not left to the shell, which keeps the
       answer to itself: that no question came up is not yet a link that opened. */
    link.addEventListener('click', () => {
      window.__clicks += 1;
      window.__TAURI_INTERNALS__.invoke('open_external', { url: 'https://example.com/', uiLanguage: 'en' }).then(
        (opened) => (window.__answer = `answered: ${opened}`),
        (err) => (window.__answer = `refused: ${err}`),
      );
    });
    return [450 * devicePixelRatio, 375 * devicePixelRatio].map(Math.round);
  });
  console.log('  waiting for the mouse and the keyboard to be left alone…');
  const hand = (...args) => {
    const out = spawnSync(
      'powershell',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', resolve(HERE, 'verify-desktop-link-click.ps1'), ...args.map(String)],
      { encoding: 'utf8' },
    );
    return (out.stdout ?? '').trim() || (out.stderr ?? '').trim().slice(0, 300);
  };
  const said = hand('-AppPid', copy.pid, '-X', spot[0], '-Y', spot[1]);
  check('the mouse clicked the link, once', said === 'clicked' && (await page.evaluate(() => window.__clicks)) === 1, said);
  const question = pressDialog(NOT_NOW, 4);
  const opened = await page.evaluate(() => window.__answer);
  check('and it opened, with no question', question === 'no dialog' && opened === 'answered: true', `${question}; ${opened}`);

  /* The browser is in front now and the mouse has just been moved: somebody is at
     the machine, in another program. */
  await sleep(3000);
  const nudged = hand('-Nudge');
  const started = Date.now();
  let took = 0;
  const asking = page.evaluate(() =>
    window.__TAURI_INTERNALS__.invoke('open_external', { url: 'https://example.com/?script', uiLanguage: 'en' }).then(
      (opened) => `answered: ${opened}`,
      (err) => `refused: ${err}`,
    ),
  );
  void asking.then(() => (took = Date.now() - started));
  await sleep(1500);
  const asked = pressDialog(NOT_NOW, 15);
  const answer = await asking;
  check(
    'a link the page asks for while the person is in another program is still asked about',
    nudged === 'nudged' && /^pressed: Open a link to example\.com\?$/.test(asked) && answer === 'answered: false',
    `${asked}; ${answer} after ${took} ms`,
  );
} catch (err) {
  check('the check ran to the end', false, err?.message ?? String(err));
} finally {
  await stopDesktop(session);
}

const failed = checks.filter((c) => !c.passed).length;
console.log(`\n${checks.length - failed}/${checks.length} checks passed`);
process.exit(failed ? 1 : 0);
