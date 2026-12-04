import { useEffect, useLayoutEffect, useRef } from 'react';

import type { EditorInstance } from '@uleditor/plugin-sdk';
import { t } from '@uleditor/i18n';

import { record } from '../shell/crash.js';
import { tabInstances, useWorkspace, type TabState } from '../state/workspace.js';
import { IconWarning } from './Icons.js';

/** The element an editor lives in, and how far what is in it was scrolled when it was last taken away. */
interface Home {
  element: HTMLElement;
  scrolled: { element: Element; top: number; left: number }[];
}

/**
 * One for every editor, for as long as there is the editor.
 *
 * The place a document has on a surface does not last as long: a tab moved to the
 * other group gets a new one, so do all of them when a group is emptied, and so
 * does a group drawn again after something in it threw. An editor mounted for a
 * second time is one that starts from the file, and what was typed and not saved
 * was gone — while its tab went on saying it was there. So an editor is mounted
 * once, into an element of its own, and that element is what is moved.
 */
const homes = new WeakMap<EditorInstance, Home>();

/**
 * One document's place on a surface: where its editor's element is shown, and
 * merely hidden while another document is in front.
 *
 * A file of its own because two surfaces hold documents: the desktop's
 * `EditorSurface`, one per tab group, and the mobile shell's `DocumentStage`
 * (ADR 0009). Both have to mount an editor exactly once, and that rule is kept
 * here, in one place.
 */
export function Pane({ tab, active, focused }: { tab: TabState; active: boolean; focused: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const wanted = useRef(focused);
  wanted.current = focused;
  const patchTab = useWorkspace((s) => s.patchTab);

  /** The caret is the editor's to take. One that cannot still holds the document. */
  const focus = (instance: EditorInstance) => {
    try {
      instance.focus();
    } catch (error) {
      record(error, { where: 'giving an editor the caret', format: tab.format, providerId: tab.providerId });
    }
  };

  /* Before the page is painted, and its end before the place is taken out of it: the
     places things were scrolled to are gone once they are not in the page. */
  useLayoutEffect(() => {
    const instance = tab.ready && !tab.error ? tabInstances.get(tab.id) : undefined;
    const place = ref.current;
    if (!instance || !place) return;

    const known = homes.get(instance);
    const home = known ?? { element: document.createElement('div'), scrolled: [] };
    place.appendChild(home.element);
    for (const { element, top, left } of home.scrolled) element.scrollTo({ top, left, behavior: 'instant' });

    if (!known) {
      homes.set(instance, home);
      home.element.style.cssText = 'flex:1;min-height:0;min-width:0;display:flex;flex-direction:column';
      /* Called from inside, so that an editor which throws at once is the same as one
         that fails later. Thrown out of an effect it took every document of the group
         with it, and what was not saved in them. */
      void (async () => instance.mount(home.element))()
        .then(() => {
          if (wanted.current) focus(instance);
        })
        /*
         * An editor that never started used to leave a tab that looked like a
         * perfectly ordinary empty document — right name, right title bar, right
         * status line, and nothing in it. The panel below already exists for a
         * document that could not be opened; this is the same thing one step
         * later, and it belongs in the same place.
         */
        .catch((error: unknown) => {
          record(error, { where: 'starting an editor', format: tab.format, providerId: tab.providerId });
          patchTab(tab.id, { error: error instanceof Error ? error.message : String(error) });
        });
    }

    return () => {
      home.scrolled = [...home.element.querySelectorAll('*')]
        .filter((element) => element.scrollTop !== 0 || element.scrollLeft !== 0)
        .map((element) => ({ element, top: element.scrollTop, left: element.scrollLeft }));
    };
  }, [tab.id, tab.ready, tab.error, patchTab]);

  // The focus follows the active tab, but only once the editor is mounted.
  useEffect(() => {
    const instance = tabInstances.get(tab.id);
    if (focused && instance && homes.has(instance)) focus(instance);
  }, [focused, tab.id]);

  if (tab.error) {
    return (
      <div className="mount" style={{ display: active ? 'flex' : 'none' }}>
        <div className="surface-error">
          <IconWarning size={22} />
          <strong>{t('This document could not be opened')}</strong>
          <p style={{ margin: 0 }}>{tab.error}</p>
          <code>{tab.name}</code>
        </div>
      </div>
    );
  }

  return (
    /* Marked because one document in the window has the caret, and `Ctrl+A`
       has to know which: selecting "everything" without it takes the tab bar,
       the tree and the status line along with the text. */
    <div className="mount" data-focused={focused ? 'true' : undefined} style={{ display: active ? 'flex' : 'none' }}>
      <div ref={ref} style={{ flex: 1, minHeight: 0, minWidth: 0, display: 'flex', flexDirection: 'column' }} />
      {!tab.ready && (
        <div className="surface-loading">{t('Loading {name}…', { name: tab.name })}</div>
      )}
    </div>
  );
}
