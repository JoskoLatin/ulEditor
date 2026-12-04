/**
 * What pages really draw, out of all that they could.
 *
 * A page is given a list of pictures, fonts and patterns and calls for them by
 * name. Many programs write one list for the whole document, so what a page *has*
 * says nothing about what is on it. What it calls for does, and that is in its
 * content — and in the content of everything it calls for, in turn.
 *
 * Used to tell what may be deleted with a page ([`pages.ts`](./pages.ts)), so it
 * errs on one side only: in doubt, a thing is drawn. One taken for drawn that is
 * not stays in the file, and is said; one taken for not drawn that is would be a
 * hole in a page nobody touched.
 */

import { PDFArray, PDFDict, PDFInvalidObject, PDFName, PDFNull, PDFRawStream, PDFStream } from 'pdf-lib';
import type { PDFContext, PDFDocument, PDFObject, PDFPage } from 'pdf-lib';

import { refsIn } from './attached.js';
import { contentsOf, decoded } from './content.js';

const name = (value: string) => PDFName.of(value);

/** The bytes as characters, one for one. A decoder would give some of them other letters. */
export function lettersOf(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 8192) out += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return out;
}

const dictOf = (object: PDFObject | undefined): PDFDict | undefined =>
  object instanceof PDFStream ? object.dict : object instanceof PDFDict ? object : undefined;

/** A value as it is written, on the node itself or on the nearest one above that has it. */
export function inherited(node: PDFDict, key: string): PDFObject | undefined {
  const seen = new Set<PDFDict>();
  for (let at: PDFObject | undefined = node; at instanceof PDFDict && !seen.has(at); at = at.lookup(name('Parent'))) {
    seen.add(at);
    const value = at.get(name(key));
    if (value && value !== PDFNull) return value;
  }
  return undefined;
}

export const isPage = (dict: PDFDict): boolean => {
  const type = dict.lookup(name('Type'));
  return type === name('Page') || type === name('Pages');
};

/**
 * Whether this is the structure tree or an element of it. A link can lead to one, and
 * from any of them the whole document is reached.
 */
export function isStructure(dict: PDFDict): boolean {
  const type = dict.lookup(name('Type'));
  if (type) return type === name('StructTreeRoot') || type === name('StructElem');
  // An action that plays something has an `S` and a `P` as well, and nothing above it.
  const parent = dict.lookup(name('P'));
  return dict.lookup(name('S')) instanceof PDFName && parent instanceof PDFDict && parent.has(name('K')) && !isPage(parent);
}

const FONTS = ['Type0', 'Type1', 'MMType1', 'TrueType', 'Type3', 'CIDFontType0', 'CIDFontType2'].map(name);

/** A font has to say that it is one, and is drawn with by readers when it does not. */
export const isFont = (object: PDFObject): boolean =>
  object instanceof PDFDict &&
  (object.lookup(name('Type')) === name('Font') || FONTS.includes(object.lookup(name('Subtype')) as PDFName));

/**
 * Whether an object shows something by itself — a picture, a form, a pattern, text
 * to be copied — and is not only what others are drawn with.
 *
 * A font does: it holds the letters that were written with it and no others, often
 * in the order they were first written in. Of a name in a font of its own that is
 * the name.
 */
export function shows(object: PDFObject): boolean {
  const dict = dictOf(object);
  if (!dict) return false;
  if (isFont(object) || dict.has(name('PatternType')) || dict.has(name('ShadingType'))) return true;
  if (!(object instanceof PDFStream)) {
    return ['CharProcs', 'ActualText', 'Alt', 'E', 'Metadata'].some((key) => dict.has(name(key)));
  }
  const subtype = dict.lookup(name('Subtype'));
  return subtype === name('Image') || subtype === name('Form');
}

/** Everything that can be reached from the given objects, not going into what `stop` says. */
export function reachedFrom(
  context: PDFContext,
  starts: Iterable<PDFObject>,
  stop: (dict: PDFDict) => boolean = () => false,
): Set<PDFObject> {
  const reached = new Set<PDFObject>();
  const stack = [...starts];
  while (stack.length > 0) {
    const object = context.lookup(stack.pop());
    if (!object || reached.has(object)) continue;
    const dict = dictOf(object);
    if (dict && dict === object && stop(dict)) continue;
    reached.add(object);
    if (dict) for (const value of dict.values()) stack.push(value);
    else if (object instanceof PDFInvalidObject) for (const ref of refsIn(object)) stack.push(ref);
    else if (object instanceof PDFArray) for (const value of object.asArray()) stack.push(value);
  }
  return reached;
}

/* ── names ───────────────────────────────────────────────────────────── */

/** What calls for something by name, and in which of the lists the name is. */
const CALLS: Record<string, PDFName> = {
  Do: name('XObject'),
  scn: name('Pattern'),
  SCN: name('Pattern'),
  sh: name('Shading'),
  gs: name('ExtGState'),
  BDC: name('Properties'),
  DP: name('Properties'),
  Tf: name('Font'),
};
const KINDS = [...new Set(Object.values(CALLS))];

/** Names called for, by the list they are in. */
type Names = Map<PDFName, Set<string>>;

/**
 * Both ways to read a name: as it is, and with every `#xx` in it read. Which of the
 * two was meant depends on who wrote it and on who has read it already.
 */
export const spellings = (word: string): string[] => {
  const read = word.replace(/#([\dA-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  return read === word ? [word] : [word, read];
};

/**
 * Everything in a content stream that could be a name called for, by list.
 *
 * Looked for and not read: what stands in a string or in the bytes of a picture
 * counts as well. By list, because many a program gives a font and a picture the
 * same name.
 *
 * Between the name and what calls for it there can be numbers. There can be comments
 * too, and what is behind one is not looked for: the name is taken to be called for by
 * everything. Hardly anybody writes one there, and each name would look through them all.
 */
export function namesIn(bytes: Uint8Array, into: Names = new Map()): Names {
  const calls =
    /\/([^\0\t\n\f\r ()<>[\]{}/%]*)(?![^\0\t\n\f\r ()<>[\]{}/%])(?=[^A-Za-z/%]*(Do|scn|SCN|sh|gs|BDC|DP|Tf|%))/g;
  for (const [, word, operator] of lettersOf(bytes).matchAll(calls)) {
    for (const kind of operator === '%' ? KINDS : [CALLS[operator!]!]) {
      const names = into.get(kind) ?? new Set<string>();
      into.set(kind, names);
      for (const spelling of spellings(word!)) names.add(spelling);
    }
  }
  return into;
}

/* ── the walk ────────────────────────────────────────────────────────── */

export interface Shown {
  /** Everything met on the way from the pages. */
  met: Set<PDFObject>;
  /** What was taken for drawn only because it could not be told, with all that it draws. */
  doubtful: Set<PDFObject>;
  /** The lists that were called from, and what in each was. */
  lists: Map<PDFDict, Set<PDFName>>;
}

/**
 * What hangs on a thing and is not drawn with it: the fonts a field could be written in,
 * which is often the list of all the pages (`fontsOfTheFields` says which of them it is),
 * and what the program that made the thing keeps there for itself.
 */
const ASIDE = new Set([name('DR'), name('PieceInfo')]);
/** By its value as well: a check box can have a state of that name, and the state is a stream. */
const isAside = (dict: PDFDict, key: PDFName): boolean => ASIDE.has(key) && dict.lookup(key) instanceof PDFDict;

/** Something with content of its own: a page, a form, a pattern, a font that is drawn. */
interface User {
  /** What it calls for; null where that cannot be read. */
  names: Names | null;
  own: PDFDict | undefined;
  /** The resources it can draw with: its own, and those of whoever draws it. */
  given: Set<PDFDict>;
  draws: Set<User>;
}

/**
 * How much looking up is done before everything is taken for drawn. A thousand real
 * pages need a fraction of it; a file made to take for ever does not get to.
 */
const ENOUGH = 5_000_000;

export function shownBy(
  doc: PDFDocument,
  pages: PDFPage[],
  stop: (dict: PDFDict) => boolean,
  /** For a page that was read: the fonts something is written in, of all that it chooses. */
  written: Map<PDFPage, Set<string>> = new Map(),
): Shown {
  const { context, catalog } = doc;
  const met = new Set<PDFObject>();
  const unsure = new Set<PDFObject>();
  const lists = new Map<PDFDict, Set<PDFName>>();

  const stack: PDFObject[] = [];
  const loans: [User, PDFDict][] = [];
  const users = new Map<PDFObject, User>();
  /** The resources somebody has drawn with already. */
  const used = new Set<PDFDict>();
  let steps = 0;

  const push = (value: PDFObject | undefined) => {
    if (value) stack.push(value);
  };

  const byName = new Map<PDFDict, Map<string, PDFName[]>>();
  /** The keys of a list by what they can be called; a key has as many spellings as a name. */
  const keysOf = (list: PDFDict): Map<string, PDFName[]> => {
    let keys = byName.get(list);
    if (keys) return keys;
    byName.set(list, (keys = new Map()));
    for (const key of list.keys()) {
      for (const spelling of spellings(lettersOf(key.asBytes()))) {
        const same = keys.get(spelling);
        if (same) same.push(key);
        else keys.set(spelling, [key]);
      }
    }
    return keys;
  };

  const read = (object: PDFObject): Names | null => {
    try {
      if (context.trailerInfo.Encrypt) return null;
      if (object instanceof PDFRawStream) return namesIn(decoded(object));
      const glyphs = object instanceof PDFDict ? object.lookup(name('CharProcs')) : undefined;
      if (!(glyphs instanceof PDFDict)) return null;
      const names: Names = new Map();
      for (const key of glyphs.keys()) {
        const glyph = glyphs.lookup(key);
        if (!(glyph instanceof PDFRawStream)) return null;
        namesIn(decoded(glyph), names);
      }
      return names;
    } catch {
      return null;
    }
  };

  const userOf = (object: PDFObject, names = read(object), own = dictOf(object)?.lookup(name('Resources'))): User => {
    const user: User = { names, own: own instanceof PDFDict ? own : undefined, given: new Set(), draws: new Set() };
    users.set(object, user);
    if (user.own) loans.push([user, user.own]);
    return user;
  };

  /** What of a called thing has content of its own. */
  const drawable = (value: PDFObject | undefined): PDFObject[] => {
    const out: (PDFObject | undefined)[] = [value];
    if (value instanceof PDFDict) {
      const mask = value.lookup(name('SMask'));
      if (mask instanceof PDFDict) out.push(mask.lookup(name('G')));
      const font = value.lookup(name('Font'));
      if (font instanceof PDFArray && font.size() > 0) out.push(font.lookup(0));
    }
    return out.filter((object): object is PDFObject =>
      object instanceof PDFStream
        ? object.dict.lookup(name('Subtype')) !== name('Image')
        : object instanceof PDFDict && object.has(name('CharProcs')),
    );
  };

  const draws = (user: User, object: PDFObject) => {
    const other = users.get(object) ?? userOf(object);
    if (user.draws.has(other)) return;
    user.draws.add(other);
    steps += user.given.size;
    for (const resources of user.given) loans.push([other, resources]);
  };

  const take = (user: User, list: PDFDict, key: PDFName) => {
    const called = lists.get(list) ?? new Set<PDFName>();
    lists.set(list, called.add(key));
    push(list.get(key));
    const value = list.lookup(key);
    if (value && !user.names) unsure.add(value);
    for (const object of drawable(value)) draws(user, object);
  };

  /** Follows what somebody draws with some resources; not their own only where those have no such name. */
  const give = (user: User, resources: PDFDict) => {
    if (user.given.has(resources)) return;
    user.given.add(resources);
    steps += 1 + user.draws.size;
    for (const other of user.draws) loans.push([other, resources]);

    if (!used.has(resources)) {
      used.add(resources);
      for (const key of resources.keys()) {
        if (!KINDS.includes(key) || !(resources.lookup(key) instanceof PDFDict)) push(resources.get(key));
      }
    }
    for (const kind of KINDS) {
      const list = resources.lookup(kind);
      if (!(list instanceof PDFDict)) continue;
      if (!lists.has(list)) lists.set(list, new Set());
      if (!user.names) {
        steps += list.keys().length;
        for (const key of list.keys()) take(user, list, key);
        continue;
      }
      const words = user.names.get(kind);
      if (!words) continue;
      steps += words.size;
      const keys = keysOf(list);
      const ownList = resources === user.own ? undefined : user.own?.lookup(kind);
      const first = ownList instanceof PDFDict ? keysOf(ownList) : undefined;
      for (const word of words) {
        if (first?.has(word)) continue;
        for (const key of keys.get(word) ?? []) take(user, list, key);
      }
    }
  };

  const form = catalog.lookup(name('AcroForm'));
  const forFields = form instanceof PDFDict ? form.lookup(name('DR')) : undefined;
  for (const page of pages) {
    let names: Names | null = null;
    try {
      if (!context.trailerInfo.Encrypt) names = namesIn(contentsOf(page));
    } catch {
      // Then everything it has is taken to be drawn.
    }
    const fonts = written.get(page);
    if (names && fonts) names.set(name('Font'), new Set([...fonts].flatMap(spellings)));
    // Often given by a level above the page, and not to be missed for that.
    const resources = context.lookup(inherited(page.node, 'Resources'));
    if (!(resources instanceof PDFDict)) push(resources);
    const user = users.get(page.node) ?? userOf(page.node, names, resources);
    for (const [key, value] of page.node.entries()) {
      if (key !== name('Parent') && key !== name('Resources') && !isAside(page.node, key)) push(value);
    }

    /* What an annotation looks like should say what it is drawn with. Where it does
       not, some readers take the page's for it and some the form's. */
    const annots = page.node.lookup(name('Annots'));
    for (let i = 0; annots instanceof PDFArray && i < annots.size(); i++) {
      const annot = annots.lookup(i);
      const looks = annot instanceof PDFDict ? annot.lookup(name('AP')) : undefined;
      for (const key of looks instanceof PDFDict ? looks.keys() : []) {
        const look = (looks as PDFDict).lookup(key);
        const states = look instanceof PDFDict ? look.keys().map((state) => look.lookup(state)) : [look];
        for (const stream of states) {
          if (!(stream instanceof PDFStream)) continue;
          draws(user, stream);
          for (const given of [forFields, context.lookup(inherited(annot as PDFDict, 'DR'))]) {
            if (given instanceof PDFDict) loans.push([users.get(stream)!, given]);
          }
        }
      }
    }
  }

  while (loans.length > 0 || stack.length > 0) {
    if (steps > ENOUGH) {
      const starts = pages.flatMap((page) => [...page.node.values(), inherited(page.node, 'Resources') ?? PDFNull]);
      const all = reachedFrom(context, starts, stop);
      return { met: all, doubtful: all, lists: new Map() };
    }
    const loan = loans.pop();
    if (loan) {
      give(...loan);
      continue;
    }
    const object = context.lookup(stack.pop());
    if (!object || met.has(object)) continue;
    const dict = dictOf(object);
    if (dict && dict === object && stop(dict)) continue;
    met.add(object);

    if (object instanceof PDFArray) for (const value of object.asArray()) push(value);
    if (object instanceof PDFInvalidObject) for (const ref of refsIn(object)) push(ref);
    if (!dict) continue;
    const hasOwn = dict.lookup(name('Resources')) instanceof PDFDict;
    // A button that turns a layer on and off does not show what is on it.
    const turns = dict.lookup(name('S')) === name('SetOCGState') ? name('State') : undefined;
    for (const [key, value] of dict.entries()) {
      if ((!hasOwn || key !== name('Resources')) && !isAside(dict, key) && key !== turns) push(value);
    }
    if (hasOwn && !users.has(object)) userOf(object);
  }

  return { met, doubtful: reachedFrom(context, unsure, stop), lists };
}
