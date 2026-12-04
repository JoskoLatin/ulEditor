/**
 * Taking pages out of a document — out of the file, and not only out of sight.
 *
 * A page that is not in the page tree is not shown. It is still in the file as long
 * as anything points at it, and a great deal does: a link or a bookmark to it, the
 * form whose fields stood on it, the structure tree, the list of pictures it shared
 * with the pages that stay. Any tool that unpacks a PDF prints it.
 *
 * The pages are put in order on the document itself and never copied into a new
 * one. Copying follows what a page points at, and a link points at a page: one
 * page taken out with a link on it brought the other along whole.
 *
 * What a deleted page showed is not looked for in the places that could hold it.
 * There are too many, and the one nobody thought of is the one that leaks. It is
 * everything that can be reached from the page, less what the pages that stay
 * really draw, and it is deleted as objects, whoever still points at them
 * ([`shown.ts`](./shown.ts)). Only what speaks of a page without being reached from
 * it — a bookmark, the structure tree, a form — has to be known by name.
 */

import {
  PDFArray,
  PDFDict,
  PDFHexString,
  PDFInvalidObject,
  PDFName,
  PDFNumber,
  PDFPageLeaf,
  PDFPageTree,
  PDFRef,
  PDFStream,
  PDFString,
} from 'pdf-lib';
import type { PDFDocument, PDFObject, PDFPage } from 'pdf-lib';

import { detach, dropPictures, dropReplacements, dropUnreachable } from './attached.js';
import { inherited, isPage, isStructure, lettersOf, namesIn, reachedFrom, shownBy, shows, spellings } from './shown.js';

const name = (value: string) => PDFName.of(value);

/** What an array holds, or the one thing that stands where a list could. */
function listed(raw: PDFObject | undefined): PDFObject[] {
  return raw instanceof PDFArray ? raw.asArray() : raw ? [raw] : [];
}

/** The dictionaries a node lists under a key. */
function dictsIn(node: PDFDict, key: string): PDFDict[] {
  return listed(node.lookup(name(key)))
    .map((item) => node.context.lookup(item))
    .filter((item): item is PDFDict => item instanceof PDFDict);
}

/**
 * Every node under the given ones, each once and after everything under it.
 *
 * Without recursion: how deep a tree goes is the file's to say.
 */
function fromTheBottom(roots: PDFDict[], under: (node: PDFDict) => PDFDict[]): PDFDict[] {
  const out: PDFDict[] = [];
  const seen = new Set<PDFDict>();
  const stack = roots.map((node) => ({ node, left: false })).reverse();
  while (stack.length > 0) {
    const { node, left } = stack.pop()!;
    if (left) {
      out.push(node);
      continue;
    }
    if (seen.has(node)) continue;
    seen.add(node);
    stack.push({ node, left: true });
    const below = under(node);
    for (let i = below.length - 1; i >= 0; i--) stack.push({ node: below[i]!, left: false });
  }
  return out;
}

/** The pairs of a name tree, or of a number tree, in the order they are written. */
function pairsOf(tree: PDFObject | undefined, key: 'Names' | 'Nums' = 'Names'): [PDFObject, PDFObject][] {
  const out: [PDFObject, PDFObject][] = [];
  const seen = new Set<PDFObject>();
  const stack: (PDFObject | undefined)[] = [tree];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!(node instanceof PDFDict) || seen.has(node)) continue;
    seen.add(node);
    const pairs = node.lookup(name(key));
    if (pairs instanceof PDFArray) {
      for (let i = 0; i + 1 < pairs.size(); i += 2) out.push([pairs.get(i), pairs.get(i + 1)]);
    }
    for (const kid of dictsIn(node, 'Kids').reverse()) stack.push(kid);
  }
  return out;
}

/** A name as it is written, whether as a string or as a name. */
function wordOf(object: PDFObject | undefined): string | null {
  if (!(object instanceof PDFString || object instanceof PDFHexString || object instanceof PDFName)) return null;
  return lettersOf(object.asBytes());
}

/** An encrypted text can be read only in the object it was written in, so it is never moved. */
const isEncrypted = (doc: PDFDocument): boolean => !!doc.context.trailerInfo.Encrypt;

/* ── the order ───────────────────────────────────────────────────────── */

/**
 * Makes these the pages of the document, in this order.
 *
 * The tree is written anew with everything on one level. What a page was given by
 * the level above it goes onto the page first, and nowhere else: what is left on a
 * level nobody is under would keep the pictures of pages that are gone.
 */
export function arrangePages(doc: PDFDocument, pages: PDFPage[]): void {
  const { context, catalog } = doc;
  relabel(doc, pages);
  for (const page of pages) {
    for (const key of PDFPageLeaf.InheritableEntries) {
      const value = inherited(page.node, key);
      if (value) page.node.set(name(key), value);
    }
  }

  const tree = PDFPageTree.withContext(context);
  const ref = context.register(tree);
  tree.set(name('Kids'), context.obj(pages.map((page) => page.ref)));
  tree.set(name('Count'), PDFNumber.of(pages.length));
  for (const page of pages) page.node.set(name('Parent'), ref);
  catalog.set(name('Pages'), ref);
}

/**
 * Keeps on each page the number it is called by — `iv`, `A-3` — which the document
 * has written down by position.
 */
function relabel(doc: PDFDocument, pages: PDFPage[]): void {
  const { context, catalog } = doc;
  const labels = catalog.lookup(name('PageLabels'));
  if (!labels) return;
  if (isEncrypted(doc)) {
    catalog.delete(name('PageLabels'));
    return;
  }

  const ranges = pairsOf(labels, 'Nums')
    .map(([from, range]) => ({ from: context.lookup(from), range: context.lookup(range) }))
    .filter((r): r is { from: PDFNumber; range: PDFDict } => r.from instanceof PDFNumber && r.range instanceof PDFDict)
    .map(({ from, range }) => ({ from: from.asNumber(), range }))
    .sort((a, b) => a.from - b.from);

  const called = new Map<PDFRef, { range: PDFDict; number: number }>();
  let at = -1;
  doc.getPages().forEach((page, i) => {
    while (at + 1 < ranges.length && ranges[at + 1]!.from <= i) at++;
    if (at < 0) return;
    const { from, range } = ranges[at]!;
    const first = range.lookup(name('St'));
    called.set(page.ref, { range, number: (first instanceof PDFNumber ? first.asNumber() : 1) + i - from });
  });

  const nums: PDFObject[] = [];
  let last: { range: PDFDict; number: number } | undefined;
  pages.forEach((page, i) => {
    const label = called.get(page.ref);
    const goesOn = label ? last?.range === label.range && last.number + 1 === label.number : !last && i > 0;
    last = label;
    if (goesOn) return;
    const range = context.obj({}) as PDFDict;
    for (const key of ['S', 'P']) {
      const value = label?.range.get(name(key));
      if (value) range.set(name(key), value);
    }
    // A page with no label of its own is called by its position.
    if (!label) range.set(name('S'), name('D'));
    range.set(name('St'), PDFNumber.of(label ? label.number : i + 1));
    nums.push(PDFNumber.of(i), range);
  });
  catalog.set(name('PageLabels'), context.obj({ Nums: nums }));
}

/**
 * Leaves the document as its pages and nothing that spoke for the whole of it.
 *
 * For pages taken out into a file of their own. What stays is what they are drawn
 * and read with: the language, the layers, and the names their links go by. A
 * field stays as it looks and is no longer tied to the form it was part of.
 */
export function keepOnlyPages(doc: PDFDocument, pages: PDFPage[]): void {
  const { catalog, context } = doc;
  for (const thread of dictsIn(catalog, 'Threads')) for (const key of thread.keys()) thread.delete(key);
  const stays = new Set(['Type', 'Pages', 'Version', 'Lang', 'OCProperties', 'Dests', 'Names'].map(name));
  for (const key of catalog.keys()) if (!stays.has(key)) catalog.delete(key);

  const names = catalog.lookup(name('Names'));
  if (names instanceof PDFDict) {
    for (const key of names.keys()) if (key !== name('Dests')) names.delete(key);
  }
  // A link can lead to an element of the structure, and would keep all of it.
  // All of it before any goes: some are known only by what is above them.
  const structure = context.enumerateIndirectObjects().filter(([, object]) => object instanceof PDFDict && isStructure(object));
  for (const [ref] of structure) context.delete(ref);

  const info = context.lookup(context.trailerInfo.Info);
  if (info instanceof PDFDict) {
    for (const key of info.keys()) if (key !== name('Title')) info.delete(key);
  }

  if (isEncrypted(doc)) return;
  for (const widget of pages.flatMap((page) => dictsIn(page.node, 'Annots'))) {
    if (widget.lookup(name('Subtype')) !== name('Widget') || !widget.has(name('Parent'))) continue;
    for (const key of ['FT', 'Ff', 'V', 'DA', 'Q', 'MaxLen', 'Opt']) {
      const value = inherited(widget, key);
      if (value) widget.set(name(key), value);
    }
    widget.delete(name('Parent'));
  }
}

/** Whether the document carries files inside it. Nothing here looks into those. */
export function hasAttachments(doc: PDFDocument): boolean {
  const names = doc.catalog.lookup(name('Names'));
  const files = names instanceof PDFDict ? names.lookup(name('EmbeddedFiles')) : undefined;
  return pairsOf(files).length > 0 || listed(doc.catalog.lookup(name('AF'))).length > 0;
}

/* ── the pages that are gone ─────────────────────────────────────────── */

/** What is being taken out, as the rest of this file asks about it. */
interface Going {
  /** Whether this is a reference to a page that is gone. */
  isGone(ref: PDFObject | undefined): boolean;
  /** Everything that goes with the pages. It grows on the way. */
  dead: Set<PDFObject>;
  /** The annotations on the pages that stay. */
  onKept: Set<PDFDict>;
}

/**
 * Takes out of the document everything that belonged to pages it no longer has.
 *
 * Which ones those are is not asked of the caller. Any page object outside the
 * tree is one: also what an earlier copy left behind a link, which no reader shows.
 * `was` are the pages as they were, for what points at one by its position.
 *
 * Returns false where it cannot be promised that nothing of them is left: a page
 * that stays cannot be read, so that there is no telling which of the things it
 * shares with a deleted one are its own, or the document says something in a way
 * that cannot be made out.
 */
export function forgetPages(doc: PDFDocument, kept: PDFPage[], was: PDFPage[]): boolean {
  const { context, catalog } = doc;

  /* What speaks of the pages by their content or their place, and is of use to
     nobody once they are others: what the program that made the document kept there
     for itself, which can be every page with each one; what Acrobat notes of pages
     it made from a website; the order articles are read in; the parts a print shop
     cuts it into; the signature that gave rights to the document as it was, and who
     had signed it. Before anything else, so that nothing is taken for drawn because
     one of these points at it. */
  const threads = dictsIn(catalog, 'Threads');
  for (const dict of [catalog, ...kept.map((page) => page.node)]) {
    for (const key of ['PieceInfo', 'SpiderInfo', 'Threads', 'B', 'DPartRoot', 'DPart', 'Perms', 'DSS']) dict.delete(name(key));
  }
  const names = catalog.lookup(name('Names'));
  if (names instanceof PDFDict) for (const key of ['IDS', 'URLS', 'Pages', 'Renditions']) names.delete(name(key));
  dropPictures(doc);
  // The document as it was before an earlier change, with the bookmarks of every page.
  for (const [ref, object] of context.enumerateIndirectObjects()) {
    if (object instanceof PDFDict && object !== catalog && object.lookup(name('Type')) === name('Catalog')) context.delete(ref);
  }

  const staying = new Set(kept.map((page) => page.ref));
  const pages = new Map<PDFRef, PDFDict>();
  for (const [ref, object] of context.enumerateIndirectObjects()) {
    if (object instanceof PDFDict && object.lookup(name('Type')) === name('Page') && !staying.has(ref)) {
      pages.set(ref, object);
    }
  }
  const gone = [...pages.values()];

  const onKept = new Set(kept.flatMap((page) => dictsIn(page.node, 'Annots')));
  const dead = new Set<PDFObject>(gone.flatMap((page) => dictsIn(page, 'Annots')).filter((annot) => !onKept.has(annot)));
  for (const thread of threads) dead.add(thread);
  const going: Going = { isGone: (ref) => ref instanceof PDFRef && pages.has(ref), dead, onKept };

  const fields = forgetFields(doc, going);
  const shownSurely = forgetShown(doc, kept, gone, fields, going);
  const namedSurely = forgetDestinations(doc, kept, was, going);
  forgetStructure(doc, gone, going);
  forgetLayers(doc, dead);

  for (const ref of pages.keys()) context.delete(ref);
  for (const [ref, object] of context.enumerateIndirectObjects()) if (dead.has(object)) context.delete(ref);

  dropUnreachable(doc);
  const readable = !context.enumerateIndirectObjects().some(([, object]) => object instanceof PDFInvalidObject);
  return shownSurely && namedSurely && readable;
}

/**
 * Takes out what only the pages that are gone showed.
 *
 * Many programs write one list of pictures and give it to every page. The picture
 * of a deleted page is then listed by all the others — a scan, most often. It is
 * not looked up in the list: the object itself goes.
 */
function forgetShown(
  doc: PDFDocument,
  kept: PDFPage[],
  gone: PDFDict[],
  fields: Set<PDFDict>,
  { dead, onKept }: Going,
): boolean {
  const { context } = doc;
  const starts: PDFObject[] = [...dead];
  const contents = new Set<PDFObject>();
  for (const page of gone) {
    const resources = inherited(page, 'Resources');
    if (resources) starts.push(resources);
    for (const [key, value] of page.entries()) if (key !== name('Parent')) starts.push(value);
    for (const part of listed(page.lookup(name('Contents')))) {
      const stream = context.lookup(part);
      if (stream) contents.add(stream);
    }
  }
  const ofAll = belongsToAll(doc);
  const theirs = reachedFrom(
    context,
    starts,
    (dict) => ofAll(dict) || onKept.has(dict) || (fields.has(dict) && !dead.has(dict)),
  );
  const shown = shownBy(
    doc,
    kept,
    (dict) => ofAll(dict) || dead.has(dict) || (fields.has(dict) && !onKept.has(dict)),
  );
  const forFields = fontsOfTheFields(doc, kept);

  for (const object of theirs) {
    if (shown.met.has(object) || forFields.has(object)) continue;
    const isLayer = object instanceof PDFDict && object.lookup(name('Type')) === name('OCG');
    if (shows(object) || contents.has(object) || isLayer) dead.add(object);
  }
  /* Written out in the list itself there is no object to delete, and each page can
     have a list of its own with the same in it. */
  for (const [list, called] of shown.lists) {
    for (const key of list.keys()) {
      const value = list.get(key);
      if (value instanceof PDFDict && shows(value) && !called.has(key) && !forFields.has(value)) list.delete(key);
    }
  }

  for (const object of shown.doubtful) if (theirs.has(object) && shows(object)) return false;
  return true;
}

/**
 * What belongs to no page in particular, and from which every page is reached: the
 * other pages, the structure, the form, and the document itself. A signature points
 * at one of the last two.
 */
const belongsToAll = ({ catalog }: PDFDocument) => {
  const form = catalog.lookup(name('AcroForm'));
  return (dict: PDFDict): boolean =>
    dict === catalog || dict === form || isPage(dict) || isStructure(dict);
};

/**
 * The fonts the fields on these pages are written in, with all that belongs to each.
 *
 * A field that brings no look of its own is drawn by the reader, in the font its `DA`
 * names. The others in the list of the form are not needed for it, and are not few:
 * LibreOffice gives the form the list of the pages, with the fonts of every one.
 */
function fontsOfTheFields(doc: PDFDocument, pages: PDFPage[]): Set<PDFObject> {
  const { context, catalog } = doc;
  const form = catalog.lookup(name('AcroForm'));
  const lists = new Set<PDFObject | undefined>(form instanceof PDFDict ? [form.lookup(name('DR'))] : []);
  const ways = new Set<PDFObject | undefined>(form instanceof PDFDict ? [form.lookup(name('DA'))] : []);
  for (const annot of pages.flatMap((page) => dictsIn(page.node, 'Annots'))) {
    lists.add(context.lookup(inherited(annot, 'DR')));
    ways.add(context.lookup(inherited(annot, 'DA')));
    // Some name a font that only the look they came with has.
    const looks = annot.lookup(name('AP'));
    const look = looks instanceof PDFDict ? looks.lookup(name('N')) : undefined;
    if (look instanceof PDFStream) lists.add(look.dict.lookup(name('Resources')));
  }

  const names = new Set<string>();
  for (const way of ways) {
    if (!(way instanceof PDFString || way instanceof PDFHexString)) continue;
    for (const word of namesIn(way.asBytes()).get(name('Font')) ?? []) names.add(word);
  }
  const found: PDFObject[] = [];
  for (const list of lists) {
    const fonts = list instanceof PDFDict ? list.lookup(name('Font')) : undefined;
    for (const [key, font] of fonts instanceof PDFDict ? fonts.entries() : []) {
      if (isEncrypted(doc) || spellings(lettersOf(key.asBytes())).some((word) => names.has(word))) found.push(font);
    }
  }
  return reachedFrom(context, found, belongsToAll(doc));
}

/**
 * Takes out the fonts of these pages that nothing is written in any more, given what
 * something still is.
 *
 * For text that was deleted: what it was written in holds its letters (`shows`).
 * A font something else is still written in stays as it is.
 *
 * Its place is not left empty. The page goes on choosing it — for the width of the
 * gap where the text was — and a font that is chosen and not there is an error.
 */
export function forgetFonts(doc: PDFDocument, written: Map<PDFPage, Set<string>>): void {
  const { context } = doc;
  const shown = shownBy(doc, doc.getPages(), belongsToAll(doc), written);
  const forFields = fontsOfTheFields(doc, doc.getPages());
  const anyFont = () => context.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica' });
  const idle = new Set<PDFObject>();
  for (const page of written.keys()) {
    const resources = context.lookup(inherited(page.node, 'Resources'));
    const fonts = resources instanceof PDFDict ? resources.lookup(name('Font')) : undefined;
    for (const key of fonts instanceof PDFDict ? fonts.keys() : []) {
      const font = (fonts as PDFDict).lookup(key);
      if (!font || shown.met.has(font) || forFields.has(font)) continue;
      idle.add(font);
      if (!((fonts as PDFDict).get(key) instanceof PDFRef)) (fonts as PDFDict).set(key, anyFont());
    }
  }
  if (idle.size === 0) return;
  for (const [ref, object] of context.enumerateIndirectObjects()) if (idle.has(object)) context.assign(ref, anyFont());
}

/**
 * Takes the layers that are gone out of the lists of them; a place left empty is not a
 * layer. What a group of them was called goes with the last one in it.
 */
function forgetLayers(doc: PDFDocument, dead: Set<PDFObject>): void {
  const seen = new Set<PDFObject>();
  /** The lists in the order they were come to, which is each one before those in it. */
  const lists: PDFArray[] = [];
  const emptied = new Set<PDFObject>();
  const stack: (PDFObject | undefined)[] = [doc.catalog.lookup(name('OCProperties'))];
  while (stack.length > 0) {
    const object = stack.pop();
    if (!object || seen.has(object)) continue;
    seen.add(object);
    if (object instanceof PDFDict) {
      if (object.lookup(name('Type')) === name('OCG')) continue;
      for (const key of object.keys()) stack.push(object.lookup(key));
    } else if (object instanceof PDFArray) {
      lists.push(object);
      for (let i = object.size() - 1; i >= 0; i--) {
        const value = object.lookup(i);
        if (value && dead.has(value)) {
          object.remove(i);
          emptied.add(object);
        } else stack.push(value);
      }
    }
  }
  for (const list of lists.reverse()) {
    for (let i = list.size() - 1; i >= 0; i--) {
      const value = list.lookup(i);
      if (!(value instanceof PDFArray) || !emptied.has(value) || value.size() > 0) continue;
      list.remove(i);
      emptied.add(list);
    }
    const hasLayers = list.asArray().some((_, i) => {
      const value = list.lookup(i);
      return value instanceof PDFDict || value instanceof PDFArray;
    });
    if (emptied.has(list) && !hasLayers) while (list.size() > 0) list.remove(list.size() - 1);
  }
}

/* ── links, bookmarks and names ──────────────────────────────────────── */

/** For pages only moved: what points at one by its position is made to point at the page. */
export function pinDestinations(doc: PDFDocument, kept: PDFPage[], was: PDFPage[]): void {
  forgetDestinations(doc, kept, was, { isGone: () => false, dead: new Set(), onKept: new Set() });
}

/**
 * Takes out every way to a page that is gone.
 *
 * A bookmark goes with the page it led to, and its name with it — usually that is
 * the heading the page began with. The ones under it that lead somewhere else move
 * up to where it was.
 */
function forgetDestinations(doc: PDFDocument, kept: PDFPage[], was: PDFPage[], { isGone }: Going): boolean {
  const { context, catalog } = doc;
  const names = catalog.lookup(name('Names'));
  const tree = names instanceof PDFDict ? names.lookup(name('Dests')) : undefined;
  const old = catalog.lookup(name('Dests'));

  /** Whether a destination written out in full is on a page that is gone. */
  const lost = (value: PDFObject | undefined): boolean => {
    let target = context.lookup(value);
    if (target instanceof PDFDict) target = target.lookup(name('D'));
    if (!(target instanceof PDFArray) || target.size() === 0) return false;
    const page = target.get(0);
    if (!(page instanceof PDFNumber)) return isGone(page);
    // Counted and not pointed at, and the count is another one now.
    const counted = was[page.asNumber()]?.ref;
    if (counted) target.set(0, counted);
    return isGone(counted);
  };

  const lostNames = new Set<string>();
  const pairs = pairsOf(tree);
  const left = pairs.filter(([key, value]) => {
    if (!lost(value)) return true;
    const word = wordOf(context.lookup(key));
    if (word !== null) lostNames.add(word);
    return false;
  });
  /* Encrypted, the same name is written differently in every place, so there is no
     telling who calls for it. */
  const told = left.length === pairs.length || !isEncrypted(doc);
  if (!told) lostNames.clear();
  else if (names instanceof PDFDict && left.length < pairs.length) {
    names.set(name('Dests'), context.obj({ Names: left.flat() }));
  }
  if (old instanceof PDFDict) {
    for (const key of old.keys()) {
      if (!lost(old.get(key))) continue;
      lostNames.add(wordOf(key)!);
      old.delete(key);
    }
  }

  const leads = (value: PDFObject | undefined): boolean => {
    const target = context.lookup(value);
    const word = wordOf(target);
    return word !== null ? lostNames.has(word) : lost(target);
  };
  const actionLeads = (action: PDFObject | undefined): boolean =>
    action instanceof PDFDict && action.lookup(name('S')) === name('GoTo') && leads(action.get(name('D')));
  const leadsAway = (from: PDFDict): boolean =>
    from.has(name('Dest')) ? leads(from.get(name('Dest'))) : actionLeads(from.lookup(name('A')));
  /** A link that also does something else is of use without its page. */
  const doesMore = (link: PDFDict): boolean => {
    const action = link.lookup(name('A'));
    return action instanceof PDFDict && action.has(name('Next'));
  };

  const opening = catalog.lookup(name('OpenAction'));
  if (lost(opening) || actionLeads(opening)) catalog.delete(name('OpenAction'));

  for (const page of kept) {
    const annots = page.node.lookup(name('Annots'));
    if (!(annots instanceof PDFArray)) continue;
    const links = annots.asArray().flatMap((_, i) => {
      const annot = annots.lookup(i);
      if (!(annot instanceof PDFDict) || annot.lookup(name('Subtype')) !== name('Link')) return [];
      return leadsAway(annot) && !doesMore(annot) ? [i] : [];
    });
    detach(doc, page, links);
  }

  forgetBookmarks(doc, leadsAway);
  return told;
}

function forgetBookmarks(doc: PDFDocument, leadsAway: (item: PDFDict) => boolean): void {
  const { context, catalog } = doc;
  const root = catalog.lookup(name('Outlines'));
  if (!(root instanceof PDFDict)) return;

  const under = new Map<PDFDict, PDFDict[]>();
  const refs = new Map<PDFDict, PDFObject>([[root, catalog.get(name('Outlines'))!]]);
  const all = fromTheBottom([root], (node) => {
    const items: PDFDict[] = [];
    let ref = node.get(name('First'));
    while (ref instanceof PDFRef) {
      const item = context.lookup(ref);
      if (!(item instanceof PDFDict) || refs.has(item)) break;
      refs.set(item, ref);
      items.push(item);
      ref = item.get(name('Next'));
    }
    under.set(node, items);
    return items;
  });

  // Every one is asked, also when the first answers: asking is what pins a position to its page.
  const away = new Set(all.filter((item) => item !== root && leadsAway(item)));
  if (away.size === 0) return;

  /** How many lines an item opens into; none when it is closed. */
  const open = new Map<PDFDict, number>();
  for (const node of all) {
    // What is under comes first, so what moves up has moved up already.
    const items = under.get(node)!.flatMap((item) => (away.has(item) ? under.get(item)! : [item]));
    under.set(node, items);
    if (away.has(node)) continue;

    const count = node.lookup(name('Count'));
    const shown = node === root || (count instanceof PDFNumber && count.asNumber() > 0);
    const lines = items.reduce((sum, item) => sum + 1 + (open.get(item) ?? 0), 0);
    open.set(node, shown ? lines : 0);

    const set = (dict: PDFDict, key: string, value: PDFObject | undefined) =>
      value ? dict.set(name(key), value) : dict.delete(name(key));
    const at = (i: number) => (items[i] ? refs.get(items[i]) : undefined);
    set(node, 'First', at(0));
    set(node, 'Last', at(items.length - 1));
    set(node, 'Count', lines > 0 ? PDFNumber.of(shown ? lines : -lines) : undefined);
    items.forEach((item, i) => {
      set(item, 'Prev', at(i - 1));
      set(item, 'Next', at(i + 1));
      set(item, 'Parent', refs.get(node));
    });
  }
  if (under.get(root)!.length === 0) catalog.delete(name('Outlines'));
}

/* ── fields ──────────────────────────────────────────────────────────── */

/**
 * Takes out the fields that stood only on pages that are gone, with what was
 * written in them. One that is also somewhere else keeps its value and that place.
 *
 * Looked for from the form down and from the pages up. Pages taken over from
 * another document have fields and no form, and those hang together by what is
 * above them.
 *
 * Returns every field there is.
 */
function forgetFields(doc: PDFDocument, { isGone, dead, onKept }: Going): Set<PDFDict> {
  const { context, catalog } = doc;
  const form = catalog.lookup(name('AcroForm'));

  /** Every field some of these belongs to. Where one has been the way up has been too. */
  const over = (annots: Iterable<PDFObject>): Set<PDFDict> => {
    const out = new Set<PDFDict>();
    for (const annot of annots) {
      if (!(annot instanceof PDFDict) || annot.lookup(name('Subtype')) !== name('Widget')) continue;
      let at = annot.lookup(name('Parent'));
      for (; at instanceof PDFDict && !out.has(at); at = at.lookup(name('Parent'))) out.add(at);
    }
    return out;
  };
  const alive = over(onKept);
  const bereft = over(dead);

  const without = (dict: PDFDict, key: string): number => {
    const items = dict.lookup(name(key));
    if (!(items instanceof PDFArray)) return 0;
    const left = items.asArray().filter((item) => {
      const target = context.lookup(item);
      return !(target && dead.has(target));
    });
    if (left.length < items.size()) dict.set(name(key), context.obj(left));
    return items.size() - left.length;
  };

  const roots = [...(form instanceof PDFDict ? dictsIn(form, 'Fields') : []), ...alive, ...bereft];
  const fields = fromTheBottom(roots, (node) => dictsIn(node, 'Kids'));
  for (const field of fields) {
    const lost = without(field, 'Kids') > 0 || bereft.has(field) || isGone(field.get(name('P')));
    if (lost && !alive.has(field) && !onKept.has(field) && dictsIn(field, 'Kids').length === 0) dead.add(field);
  }

  if (form instanceof PDFDict) {
    without(form, 'Fields');
    without(form, 'CO');
    /* The same form once more, with the text of every page and every value in it.
       Readers fall back on the fields. */
    form.delete(name('XFA'));
  }
  return new Set(fields);
}

/* ── the structure tree ──────────────────────────────────────────────── */

/**
 * Takes out of the structure tree what stood for content on pages that are gone.
 *
 * An element that had nothing but that goes whole. One that also speaks for a page
 * that stays keeps its place and loses the text written in place of its content,
 * since part of what that text says is gone.
 */
function forgetStructure(doc: PDFDocument, gone: PDFDict[], { isGone, dead, onKept }: Going): void {
  const { context, catalog } = doc;
  const root = catalog.lookup(name('StructTreeRoot'));
  if (!(root instanceof PDFDict)) return;

  /** Content on a page, or an annotation — and not another element. */
  const isContent = (kid: PDFDict) => kid.has(name('Obj')) || kid.has(name('MCID'));

  const pageOf = new Map<PDFDict, PDFObject | undefined>();
  const elements = fromTheBottom([root], (node) => {
    const below = dictsIn(node, 'K').filter((kid) => !isContent(kid));
    for (const kid of below) if (!pageOf.has(kid)) pageOf.set(kid, kid.get(name('Pg')) ?? pageOf.get(node));
    return below;
  });

  /** Elements that have content on a page that stays. */
  const live = new Set<PDFDict>();
  /** Elements left with nothing under them by a link that went. */
  const hollow = new Set<PDFDict>();
  const touched = new Set<PDFDict>();
  for (const node of elements) {
    const kids = listed(node.lookup(name('K')));
    /** Whether content on a page that is gone was under it. */
    let lost = false;
    const left = kids.filter((raw) => {
      const kid = context.lookup(raw);
      if (kid instanceof PDFDict && !isContent(kid)) {
        if (hollow.has(kid)) return false;
        if (dead.has(kid)) {
          lost = true;
          return false;
        }
        if (live.has(kid)) live.add(node);
        if (touched.has(kid)) touched.add(node);
        return true;
      }
      if (!(kid instanceof PDFDict || kid instanceof PDFNumber)) return false;

      const object = kid instanceof PDFDict ? kid.lookup(name('Obj')) : undefined;
      // A link that led to one of the pages: it was on a page that stays, and went.
      if (kid instanceof PDFDict && kid.has(name('Obj')) && !object) return false;
      const page = (kid instanceof PDFDict ? kid.get(name('Pg')) : undefined) ?? pageOf.get(node);
      if (isGone(page) || (object && dead.has(object))) {
        lost = true;
        return false;
      }
      live.add(node);
      // Nothing says which page it is on: it stays, and what is said in its place does not.
      if (!page && !(object instanceof PDFDict && onKept.has(object))) touched.add(node);
      return true;
    });

    if (left.length < kids.length) {
      if (left.length === 0) node.delete(name('K'));
      else node.set(name('K'), left.length === 1 ? left[0]! : context.obj(left));
    }
    if (lost || (kids.length === 0 && isGone(pageOf.get(node)))) touched.add(node);
    if (node === root || live.has(node)) continue;
    if (lost || isGone(node.get(name('Pg')))) dead.add(node);
    else if (left.length === 0 && kids.length > 0) hollow.add(node);
  }
  for (const node of touched) dropReplacements(node);
  for (const node of hollow) dead.add(node);

  /* The way from the content back to its element is written down as well, and a
     file can have an element there that hangs in no tree. */
  const numbers = new Set<number>();
  for (const object of [...gone, ...dead]) {
    const dict = object instanceof PDFStream ? object.dict : object;
    if (!(dict instanceof PDFDict)) continue;
    for (const key of ['StructParents', 'StructParent']) {
      const number = dict.lookup(name(key));
      if (number instanceof PDFNumber) numbers.add(number.asNumber());
    }
  }
  const inTree = new Set(elements);
  for (const [key, value] of pairsOf(root.lookup(name('ParentTree')), 'Nums')) {
    const number = context.lookup(key);
    const theirs = number instanceof PDFNumber && numbers.has(number.asNumber());
    for (const raw of listed(context.lookup(value))) {
      const element = context.lookup(raw);
      if (!(element instanceof PDFDict) || inTree.has(element)) continue;
      if (theirs || isGone(element.get(name('Pg')))) dead.add(element);
    }
  }

  // Encrypted, the names stay where they are; what they stood for is gone all the same.
  if (isEncrypted(doc)) return;
  const ids = pairsOf(root.lookup(name('IDTree')));
  const known = ids.filter(([, value]) => {
    const element = context.lookup(value);
    return element instanceof PDFDict && !dead.has(element);
  });
  if (known.length < ids.length) root.set(name('IDTree'), context.obj({ Names: known.flat() }));
}
