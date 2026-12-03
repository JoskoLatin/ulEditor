/**
 * A file dragged from outside onto the window opens, **in the desktop application**.
 *
 * It did not, from 2026-10-06 until it was reported on 2026-12-03. The core had
 * taken the drop over from the page (ADR 0005) and listened for the webview's
 * event, which Tauri sends only for a webview added beside another; for a
 * window's own it is an event of the window. The page still drew its "drop here"
 * over the window, so everything looked right up to the moment of letting go —
 * and every other check hands files over as a second copy of the program does,
 * which is another road.
 *
 * So this drags a real file with the real mouse (`verify-desktop-drop.ps1`). It
 * takes the pointer for about two seconds, and waits for the machine to be left
 * alone first — eight seconds without a key or a move.
 *
 * Windows only, like the other desktop checks, and run by hand.
 *
 *   node tools/verify-desktop-drop.mjs
 */

import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { checkCopies, startDesktop, stopDesktop } from './desktop-session.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

const checks = [];
function check(name, passed, detail = '') {
  checks.push({ name, passed, detail });
  console.log(`[${passed ? '  ok  ' : ' FAIL '}] ${name}${detail ? `  — ${detail}` : ''}`);
}

const base = await mkdtemp(join(tmpdir(), 'ul-drop-'));
const note = join(base, 'bilješka.md');
const folder = join(base, 'mapa');
await writeFile(note, '# Ispušteno\n\nTekst iz datoteke.\n');
await mkdir(folder);
await writeFile(join(folder, 'unutra.txt'), 'u mapi\n');

let session;
try {
  session = await startDesktop({ port: 9354, identifier: 'org.uleditor.app.check' });
  const { page, profile } = session;
  check('attached to the desktop application', true);
  const [copy] = checkCopies(profile);
  if (!copy) throw new Error('the program this check started was not found');

  const drag = (...paths) => {
    console.log('  waiting for the mouse and the keyboard to be left alone…');
    const out = spawnSync(
      'powershell',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', resolve(HERE, 'verify-desktop-drop.ps1'), '-AppPid', String(copy.pid), '-Paths', paths.join('|')],
      { encoding: 'utf8' },
    );
    return (out.stdout ?? '').trim().split(/\r?\n/).pop() || (out.stderr ?? '').trim().slice(0, 300);
  };
  const shows = (locator) =>
    locator
      .first()
      .waitFor({ timeout: 8_000 })
      .then(() => true)
      .catch(() => false);

  /* Taken, whatever the effect is called: the drop target leaves it as the source
     offered it. "None" is a drop nobody took. */
  const taken = (said) => said.startsWith('dropped: ') && said !== 'dropped: None';

  const first = drag(note);
  check('Windows let the file go on the window', taken(first), first);
  check('and it opened in a tab', await shows(page.locator('.tab .name', { hasText: 'bilješka.md' })));
  check('with what is in it', await shows(page.locator('.mount[data-focused="true"]', { hasText: 'Tekst iz datoteke' })));

  const second = drag(folder);
  check('a folder is let go the same way', taken(second), second);
  check('and opens in the tree', await shows(page.locator('.tree-row', { hasText: 'unutra.txt' })));
  check('nothing of the drop is left over the window', (await page.getByText('Drop', { exact: false }).count()) === 0);
} catch (err) {
  check('the check ran to the end', false, err?.message ?? String(err));
} finally {
  await stopDesktop(session);
}

const failed = checks.filter((c) => !c.passed).length;
console.log(`\n${checks.length - failed}/${checks.length} checks passed`);
process.exit(failed ? 1 : 0);
