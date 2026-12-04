/**
 * The actions that tie the file system, the editor registry and the UI state
 * together.
 *
 * Everything the user can trigger — from a menu, the palette or the keyboard —
 * passes through these functions, so there is exactly one place where, say,
 * whether a save is allowed gets decided.
 */

import {
  ChangedOutsideError,
  hasCapability,
  type DocumentHandle,
  type SavePlan,
  type SaveResult,
  type Uri,
} from '@uleditor/plugin-sdk';
import { t } from '@uleditor/i18n';

import { isHandheld, type Shell } from '../host/index.js';
import { detectByName } from '../host/detect.js';
import { record } from './crash.js';
import { isNarrow } from './narrow.js';
import { forget, rememberFile, rememberFolder } from './recent.js';
import { documentScope } from '../host/document-scope.js';
import {
  activeTabId,
  tabDocuments,
  tabInstances,
  tabScopes,
  useWorkspace,
  type TabState,
  type TreeNode,
} from '../state/workspace.js';

let counter = 0;
const nextId = () => `tab-${++counter}`;

/* ── opening ─────────────────────────────────────────────────────────── */

/**
 * On a narrow screen the panel covers the document, so it has to go the moment a
 * selection is made — otherwise the user opens a file and finds themselves
 * looking at the list they opened it from. On desktop the panel stays: there it
 * sits beside the content rather than over it, and the next document is chosen
 * from the same list.
 */
function dismissPanelOnNarrow(): void {
  if (isNarrow()) useWorkspace.getState().setSidebarVisible(false);
}

export async function openDocument(shell: Shell, doc: DocumentHandle): Promise<void> {
  const store = useWorkspace.getState();
  dismissPanelOnNarrow();

  const existing = store.tabs.find((t) => t.uri === doc.uri);
  if (existing) {
    store.activateTab(existing.id);
    return;
  }

  const provider = shell.registry.resolve(doc);
  const id = nextId();

  const tab: Omit<TabState, 'group'> = {
    id,
    uri: doc.uri,
    name: doc.name,
    format: doc.detection.format,
    providerId: provider?.id ?? null,
    dirty: false,
    status: '',
    error: provider ? null : shell.registry.explainMissing(doc),
    readonly: doc.stat.readonly || !provider || !hasCapability(provider, 'edit'),
    ready: false,
  };

  tabDocuments.set(id, doc);
  store.addTab(tab);
  /* Remembered on open rather than on close: a document opened and left open is
     still the last thing worked on, and a crash should not lose that. */
  rememberFile(shell, { uri: doc.uri, name: doc.name });

  if (!provider) return;

  try {
    /* The editor gets the tab's own view of the host, which reads and saves
       its document as a reading the core compares every save with (ADR 0006). */
    const scope = documentScope(shell, doc);
    tabScopes.set(id, scope);
    const instance = await provider.createInstance(scope.host, scope.doc);
    tabInstances.set(id, instance);

    instance.onDirtyChange((dirty) => useWorkspace.getState().patchTab(id, { dirty }));
    instance.onStatusChange((status) => useWorkspace.getState().patchTab(id, { status }));

    // Only now does the surface know it has something to mount.
    useWorkspace.getState().patchTab(id, { ready: true });
  } catch (err) {
    useWorkspace.getState().patchTab(id, {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export async function openUri(
  shell: Shell,
  uri: Uri,
  opts?: {
    quiet?: boolean;
    /**
     * Whether a refused open may claim the file and try again.
     *
     * Only for a file somebody pointed at earlier — the recent list, the
     * session, the library — or a definition the language server pointed at.
     * The core lets in only what it offered or what a remembered consent
     * covers, as far as that goes (ADR 0005): a library document or a
     * definition is let in to be read, and nothing beside it. Not for a search
     * hit or a name from Ctrl+P: those come from walking the folders already
     * open, so a refusal there means the walk reached outside them.
     */
    adopt?: boolean;
  },
): Promise<void> {
  try {
    await openDocument(shell, await shell.fs.open(uri));
  } catch (err) {
    /* The recent list and the session survive a restart; the desktop sandbox
       does not — it starts every launch with no roots at all, so the first
       open of a remembered file is refused. Pointing at the file again is the
       same explicit gesture the file picker makes, so it re-registers the
       file's folder and the open is tried once more. */
    if (opts?.adopt && shell.fs.adoptPaths) {
      try {
        const [doc] = (await shell.fs.adoptPaths([uri])).documents;
        if (doc) {
          await openDocument(shell, doc);
          return;
        }
        /* Re-adopting found nothing, and the only way it does that quietly is
           the file itself being gone. Said as that, not as a sandbox refusal. */
        err = new Error(t('The file no longer exists.'));
      } catch {
        /* The retry failing leaves the original error standing. */
      }
    }
    /* A file that will not open is dropped from the recent list. Leaving it
       there means an error message on every click, and after two of those the
       list is not trusted again. */
    forget(shell, uri);
    // Restoring a session opens files the user did not just ask for; if one no
    // longer exists, that is not an error worth interrupting startup for.
    if (opts?.quiet) return;
    shell.notify.show('error', t('Could not open the document: {reason}', { reason: describe(err) }));
  }
}

export async function openFiles(shell: Shell): Promise<void> {
  try {
    const docs = await shell.fs.pickFiles({ multiple: true });
    for (const doc of docs) await openDocument(shell, doc);
  } catch (err) {
    if (isAbort(err)) return;
    shell.notify.show('error', t('Could not open the files: {reason}', { reason: describe(err) }));
  }
}

/**
 * Whether a tab can be made one that saves: its editor edits, and only the
 * document's own access is in the way — it came from the library on desktop,
 * or from F12, or out of a conversion (ADR 0005).
 */
export function canOpenForEditing(shell: Shell, id: string | null): boolean {
  if (!id || !shell.fs.openForEditing) return false;
  const tab = useWorkspace.getState().tabs.find((t) => t.id === id);
  const doc = tabDocuments.get(id);
  if (!tab?.readonly || !doc?.stat.readonly) return false;
  const provider = shell.registry.resolve(doc);
  return !!provider && hasCapability(provider, 'edit');
}

/**
 * "Open for editing…": the system's own file dialog, on the document, and the
 * core grants what is picked there — the page only asks (ADR 0005). Picked as
 * it is, the tab saves from now on, with whatever was typed into it kept;
 * another file picked instead is opened beside it, as "Open files" would.
 */
export async function openForEditing(shell: Shell, id: string): Promise<void> {
  const tab = useWorkspace.getState().tabs.find((t) => t.id === id);
  if (!tab || !shell.fs.openForEditing || !canOpenForEditing(shell, id)) return;
  let picked: Awaited<ReturnType<NonNullable<typeof shell.fs.openForEditing>>>;
  try {
    picked = await shell.fs.openForEditing(tab.uri);
  } catch (err) {
    shell.notify.show('error', err instanceof Error ? err.message : String(err));
    return;
  }
  if (!picked) return;
  if (picked.uri !== tab.uri) {
    await openUri(shell, picked.uri);
    return;
  }
  if (picked.readonly) {
    shell.notify.show('warning', t('{name} is still read-only: the file itself is marked so.', { name: tab.name }));
    return;
  }
  useWorkspace.getState().patchTab(id, { readonly: false });
  shell.notify.show('info', t('{name} can be saved now.', { name: tab.name }));
}

/**
 * A drawing nothing here reads, shown as the PDF LibreOffice makes of it.
 *
 * `.cdr` is CorelDRAW's own format and libcdr is the only thing that reads it;
 * `.eps` and `.ps` are PostScript, which means an interpreter rather than a
 * parser. This is the one place in the program where a four-hundred-megabyte
 * office suite is the right instrument, and it is asked for by name rather than
 * assumed: without it the person is told which formats that costs.
 *
 * The result is **a copy in the temporary folder**, and the notice says so. The
 * drawing itself is never touched and nothing is ever written beside it — the
 * folder a `.cdr` lives in is usually somebody's work.
 */
export async function openThroughLibreOffice(shell: Shell, uri: Uri): Promise<void> {
  const name = uri.split(/[\\/]/).pop() ?? uri;

  /* LibreOffice runs only beside the desktop app. A browser or a phone has
     nowhere to install it, so it is not offered there (ADR 0007). */
  if (shell.platform === 'web' || isHandheld()) {
    shell.notify.show('warning', t('Only the desktop app converts {name}, through LibreOffice.', { name }));
    return;
  }

  if (!shell.convert.toPdfFile || !(await shell.convert.available())) {
    shell.notify.show(
      'warning',
      t('{name} needs LibreOffice, which is not installed. Install it and open the file again.', {
        name,
      }),
      shell.openExternal
        ? [
            {
              label: t('Get LibreOffice'),
              run: () => shell.openExternal?.('https://www.libreoffice.org/download/download-libreoffice/'),
            },
          ]
        : [],
    );
    return;
  }

  /* Sticky: a cold LibreOffice profile takes its time on the first run, and a
     notice that vanished after four seconds would leave somebody looking at an
     unchanged window wondering whether anything was happening. */
  const working = shell.notify.show('info', t('Converting {name} through LibreOffice…', { name }));

  try {
    const path = await shell.convert.toPdfFile(uri);
    working.dispose();

    /* The PDF alone is claimed — the core offered it, to be read — not the
       folder it was written to: that is the program's own cache, and has no
       business in the tree or a search. */
    const document = (await shell.fs.adoptPaths?.([path]).catch(() => undefined))?.documents[0];
    if (!document) {
      shell.notify.show('error', t('The conversion produced a file this program could not open.'));
      return;
    }

    await openDocument(shell, document);
    shell.notify.show(
      'info',
      t("{name} was converted to PDF. This is a copy in ulEditor's own folder — the original is untouched.", {
        name,
      }),
    );
  } catch (err) {
    working.dispose();
    shell.notify.show(
      'error',
      t('{name} could not be converted: {reason}', { name, reason: describe(err) }),
    );
  }
}

export async function openFolder(shell: Shell): Promise<void> {
  try {
    const root = await shell.fs.pickDirectory();
    if (root) await addRoot(shell, root);
  } catch (err) {
    if (isAbort(err)) return;
    shell.notify.show('error', t('Could not open the folder: {reason}', { reason: describe(err) }));
  }
}

/**
 * Adds a folder as a tree root and reads the first level straight away.
 *
 * The tree is then **shown**, and that is not decoration. A root added while the
 * panel is closed, or while it is showing the library, changes nothing anybody
 * can see — the person clicks their folder, the screen stays exactly as it was,
 * and they conclude the click was ignored. The one exception is the session
 * restore, which passes `reveal: false`: it re-adds every root from last time
 * and must not overrule whichever panel the person left open.
 */
export async function addRoot(
  shell: Shell,
  root: { uri: Uri; name: string },
  opts?: { reveal?: boolean; expanded?: boolean },
): Promise<void> {
  /* The recent list and the session survive a restart; the desktop sandbox
     does not — it starts every launch with no roots at all. A remembered
     folder is therefore handed back to it before it is read. For a folder
     that was just picked or dropped this re-registers a root that is already
     there, which changes nothing. */
  if (shell.fs.adoptPaths) {
    const { directories } = await shell.fs.adoptPaths([root.uri]);
    if (directories.length === 0) throw new Error(t('The folder no longer exists.'));
  }
  const children = await shell.fs.readDirectory(root.uri);
  /* A folder opened by hand unfolds — that is what was asked for. A restored
     one stays shut: several of them all unfolded bury each other, and the
     morning after, the shelf reads better than the spread. The first level is
     read either way, so unfolding one later is a click, not a wait. */
  const node: TreeNode = {
    uri: root.uri,
    name: root.name,
    kind: 'directory',
    depth: 0,
    expanded: opts?.expanded !== false,
    format: 'unknown',
    children: children.map((child) => toNode(child, 1)),
    modified: null,
  };

  const { tree, setTree, setSidebarView } = useWorkspace.getState();
  setTree([...tree.filter((n) => n.uri !== node.uri), node]);
  rememberFolder(shell, root);
  if (opts?.reveal !== false) setSidebarView('explorer');
}

/**
 * Reads a folder again, for the files that appeared in it since.
 *
 * The tree is read lazily and never watched, so a file saved by another
 * program is simply not there — this is how it arrives. Which branches were
 * open is carried across: re-reading a tree and finding it collapsed to a
 * single line loses the place the person was working in, which is a worse
 * failure than the stale list it fixed.
 *
 * A folder that has gone away since is dropped, with its name said — the same
 * treatment `openRecentFolder` gives one.
 */
export async function refreshRoot(shell: Shell, root: TreeNode): Promise<void> {
  const { updateNode, setTree, tree } = useWorkspace.getState();

  /** Which directories were open, so the re-read can put them back. */
  const openBefore = new Map<Uri, TreeNode>();
  const collect = (node: TreeNode) => {
    if (node.kind !== 'directory' || !node.expanded) return;
    openBefore.set(node.uri, node);
    for (const child of node.children ?? []) collect(child);
  };
  collect(root);

  /** Reads one directory and, below it, whatever was open before. */
  const reread = async (node: TreeNode): Promise<TreeNode[]> => {
    const entries = await shell.fs.readDirectory(node.uri);
    const children: TreeNode[] = [];
    for (const entry of entries) {
      const child = toNode(entry, node.depth + 1);
      if (child.kind === 'directory' && openBefore.has(child.uri)) {
        child.expanded = true;
        child.children = await reread(child).catch(() => []);
      }
      children.push(child);
    }
    return children;
  };

  try {
    const children = await reread(root);
    updateNode(root.uri, { children, expanded: true });
    shell.notify.show('info', t('{name}: {n} entries', { name: root.name, n: children.length }));
  } catch (err) {
    setTree(tree.filter((n) => n.uri !== root.uri));
    if (shell.platform === 'desktop') {
      /* Out of the sandbox, as Remove does, keeping the documents open from it
         — a document open from it has to be able to save — and the folder in
         Recent: a stick pulled out, a share that blinked, may be back in a
         moment, and opening it again is a click (ADR 0005). */
      void releaseRoot(shell, root.uri, true);
    } else {
      /* The web has nothing to keep, and lets the folder's handle go. */
      forget(shell, root.uri);
      void shell.fs.forgetRoot?.(root.uri);
    }
    shell.notify.show('error', t('Could not read the folder: {reason}', { reason: describe(err) }));
  }
}

/**
 * Takes a folder off the tree.
 *
 * Nothing on disk is touched — the folder stops being shown, which is the only
 * thing a file tree has any business doing to somebody's documents. Its open
 * documents stay open: they were opened from it, not by it, and closing tabs
 * somebody is working in would be a surprise nobody asked for.
 */
export function removeRoot(shell: Shell, root: TreeNode): void {
  const { tree, setTree } = useWorkspace.getState();
  setTree(tree.filter((node) => node.uri !== root.uri));
  forget(shell, root.uri);
  void releaseRoot(shell, root.uri, false);
}

/**
 * Lets a folder go from the sandbox, keeping what is open from it.
 *
 * On the desktop a folder off the tree leaves the sandbox as well. A document
 * still open from it stays in on its own — otherwise its next save would be
 * refused as outside the folders that are open, which is the work somebody is
 * in the middle of. `remember: false` forgets the consent to the folder too: it
 * was taken out of Recent.
 */
async function releaseRoot(shell: Shell, uri: Uri, remember: boolean): Promise<void> {
  if (!shell.fs.forgetRoot) return;
  const inside = useWorkspace
    .getState()
    .tabs.map((tab) => tab.uri)
    .filter((tab) => tab.startsWith(`${uri}\\`) || tab.startsWith(`${uri}/`));
  await shell.fs.forgetRoot(uri, inside, remember);
}

/**
 * A folder chosen from the list of recent ones.
 *
 * Separate from `addRoot` because of what happens when it fails. A folder that
 * has been moved or deleted since must leave the list, exactly as a file that
 * will not open does — otherwise every click on it is an error message, and
 * after two of those the list is not trusted again.
 */
export async function openRecentFolder(shell: Shell, root: { uri: Uri; name: string }): Promise<void> {
  try {
    await addRoot(shell, root);
  } catch (err) {
    forget(shell, root.uri);
    // A folder that is in the tree already stays in it, and in the sandbox.
    if (!useWorkspace.getState().tree.some((node) => node.uri === root.uri)) {
      void releaseRoot(shell, root.uri, false);
    }
    shell.notify.show('error', t('Could not open the folder: {reason}', { reason: describe(err) }));
  }
}

/**
 * A drop onto the window. The web gives `File` objects, desktop gives paths — the
 * difference lives here, not in the component that catches the event.
 *
 * A dropped folder becomes a tree root, a dropped file becomes a tab.
 */
export async function adoptDropped(
  shell: Shell,
  payload: { files?: FileList | File[]; paths?: string[] },
): Promise<void> {
  try {
    if (payload.paths?.length && shell.fs.adoptPaths) {
      const { documents, directories } = await shell.fs.adoptPaths(payload.paths);
      for (const dir of directories) await addRoot(shell, dir);
      for (const doc of documents) await openDocument(shell, doc);
      return;
    }

    if (payload.files && shell.fs.adoptFiles) {
      for (const doc of await shell.fs.adoptFiles(payload.files)) {
        await openDocument(shell, doc);
      }
    }
  } catch (err) {
    shell.notify.show(
      'error',
      t('Could not open what was dropped: {reason}', { reason: describe(err) }),
    );
  }
}

function toNode(
  entry: { uri: Uri; name: string; kind: 'file' | 'directory' | 'link'; modified?: number | null },
  depth: number,
): TreeNode {
  return {
    uri: entry.uri,
    name: entry.name,
    kind: entry.kind,
    depth,
    expanded: false,
    children: null,
    format: entry.kind === 'directory' ? 'unknown' : detectByName(entry.name).format,
    modified: entry.modified ?? null,
  };
}

/** Directories are read only when first expanded — a repository with thousands
 *  of files would otherwise block the UI for seconds. */
export async function toggleDirectory(shell: Shell, node: TreeNode): Promise<void> {
  const { updateNode } = useWorkspace.getState();

  if (node.expanded) {
    updateNode(node.uri, { expanded: false });
    return;
  }

  if (node.children) {
    updateNode(node.uri, { expanded: true });
    return;
  }

  try {
    const entries = await shell.fs.readDirectory(node.uri);
    updateNode(node.uri, {
      expanded: true,
      children: entries.map((entry) => toNode(entry, node.depth + 1)),
    });
  } catch (err) {
    shell.notify.show('error', t('Could not read the folder: {reason}', { reason: describe(err) }));
  }
}

/* ── closing ─────────────────────────────────────────────────────────── */

export async function closeTab(shell: Shell, id: string): Promise<void> {
  const tab = useWorkspace.getState().tabs.find((t) => t.id === id);
  if (!tab) return;
  /* A save of it is waiting for an answer: closing now would leave that save
     to write into a document nobody has open. */
  if (pendingSaves.has(id)) return;

  if (tab.dirty) {
    const answer = await confirmDiscard(shell, tab);
    if (answer === 'cancel') return;
    if (answer === 'save') {
      const saved = await saveTab(shell, id);
      if (!saved) return;
    }
  }

  try {
    tabInstances.get(id)?.unmount();
  } catch (error) {
    // One that broke while starting can break while ending, and the tab goes all the same.
    record(error, { where: 'ending an editor', format: tab.format, providerId: tab.providerId });
  }
  tabInstances.delete(id);
  tabDocuments.delete(id);
  void tabScopes.get(id)?.release().catch(() => {});
  tabScopes.delete(id);
  useWorkspace.getState().closeTab(id);
}

function confirmDiscard(shell: Shell, tab: TabState): Promise<'save' | 'discard' | 'cancel'> {
  return new Promise((resolve) => {
    const handle = shell.notify.show(
      'warning',
      t('{name} has unsaved changes.', { name: tab.name }),
      [
        { label: t('Cancel'), cancel: true, run: () => (handle.dispose(), resolve('cancel')) },
        { label: t('Discard'), run: () => (handle.dispose(), resolve('discard')) },
        { label: t('Save'), run: () => (handle.dispose(), resolve('save')) },
      ],
    );
  });
}

/* ── saving ──────────────────────────────────────────────────────────── */

/**
 * Tabs with a save waiting on the person. One save per tab at a time: a second
 * Ctrl+S while the first one's question stands would prepare a second plan
 * and write twice.
 */
const pendingSaves = new Set<string>();

/**
 * Saves a tab — and asks first, never after (ADR 0004).
 *
 * The editor works the save out without writing it (`prepareSave`); if it
 * would lose something, the person is asked, and only a yes writes. If the
 * write is refused because the file was changed or replaced outside ulEditor
 * since it was opened, the person is asked again, and a yes writes over it —
 * once. Nothing is written before either answer, and a Cancel to either
 * leaves the file as it is and the tab still unsaved.
 */
export async function saveTab(shell: Shell, id: string): Promise<boolean> {
  if (pendingSaves.has(id)) return false;
  const state = useWorkspace.getState();
  const tab = state.tabs.find((t) => t.id === id);
  const instance = tabInstances.get(id);
  if (!tab || !instance) return false;

  if (tab.readonly) {
    shell.notify.show(
      'warning',
      t('{name} is open read-only.', { name: tab.name }),
      canOpenForEditing(shell, id)
        ? [{ label: t('Open for editing…'), run: () => void openForEditing(shell, id) }]
        : [],
    );
    return false;
  }

  pendingSaves.add(id);
  try {
    const plan: SavePlan = instance.prepareSave
      ? await instance.prepareSave()
      : { lost: [], commit: (options) => instance.save(undefined, options) };

    if (plan.lost.length > 0) {
      const answer = await shell.notify.fidelityWarning(tab.uri, plan.lost);
      if (answer === 'cancel') return false;
    }
    /* The question is not modal: the tab may have been given another editor
       while it stood. Its plan is not that editor's to write. */
    if (tabInstances.get(id) !== instance) return false;

    let result: SaveResult;
    try {
      result = await plan.commit();
    } catch (err) {
      if (!(err instanceof ChangedOutsideError)) throw err;
      const answer = await askOverwrite(shell, tab.name);
      if (answer === 'cancel' || tabInstances.get(id) !== instance) return false;
      /* Once. A second refusal is reported below as a failed save. */
      result = await plan.commit({ overwriteChanged: true });
    }

    /* An editor without `prepareSave` could only say what it lost after it
       had written. That is told, with no Cancel that could undo nothing. */
    if (!instance.prepareSave && result.lostFidelity.length > 0) {
      shell.notify.show(
        'warning',
        t('Saved {name}, but not everything from the original could be reproduced.', {
          name: tab.name,
        }),
      );
    }

    /* A save that could not write back into its own file wrote a new one —
       the old `.xls` converted to `.xlsx`. The tab follows it: it is the file
       the next save goes to, and a tab still named after the original would
       send the person looking for their changes in the wrong document. */
    if (result.uri !== tab.uri) {
      const name = result.uri.split(/[\\/]/).pop() ?? result.uri;
      useWorkspace.getState().patchTab(id, { uri: result.uri, name });
      rememberFile(shell, { uri: result.uri, name });
      shell.notify.show('info', t('Saved as {name}', { name }));
      return true;
    }

    shell.notify.show('info', t('Saved: {name}', { name: tab.name }));
    return true;
  } catch (err) {
    // The person closed the "where to" dialog; that is not a failure to report.
    if (isAbort(err)) return false;
    shell.notify.show('error', t('Save failed: {reason}', { reason: describe(err) }));
    return false;
  } finally {
    pendingSaves.delete(id);
  }
}

function askOverwrite(shell: Shell, name: string): Promise<'overwrite' | 'cancel'> {
  return new Promise((resolve) => {
    const handle = shell.notify.show(
      'warning',
      t('{name} was changed outside ulEditor since it was opened.', { name }),
      [
        { label: t('Cancel'), cancel: true, run: () => (handle.dispose(), resolve('cancel')) },
        { label: t('Overwrite'), run: () => (handle.dispose(), resolve('overwrite')) },
      ],
    );
  });
}

export async function saveActive(shell: Shell): Promise<void> {
  const id = activeTabId();
  if (id) await saveTab(shell, id);
}

/* ── helpers ─────────────────────────────────────────────────────────── */

function isAbort(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError';
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
