/**
 * Reading an EPUB archive.
 *
 * An EPUB is a ZIP with XHTML inside, so the job comes in three steps: find the
 * catalogue (`container.xml` → OPF), assemble the chapter order (the spine) and
 * turn each chapter into safe DOM.
 *
 * Two decisions the user can see:
 *
 * 1. **The publisher's CSS is deliberately not applied.** Books carry styles
 *    that pin down font size, colours and margins — precisely what the reading
 *    room hands the user to change. The text is displayed in the reading room's
 *    typography, and that is reported honestly through `notes`.
 * 2. **Content always passes through DOMPurify.** The XHTML comes from a file
 *    somebody downloaded off the internet; `innerHTML` without sanitisation
 *    would be XSS in your own application.
 */

import { strFromU8 } from 'fflate';
import { unzipWithin, ArchiveTooLarge, ArchiveTooSlow } from '@uleditor/archive';
import DOMPurify from 'dompurify';
import { t } from '@uleditor/i18n';

export interface BookChapter {
  /** `id` iz OPF manifesta. */
  id: string;
  /** The normalised path inside the archive — links are resolved against it. */
  href: string;
  title: string;
  /** The live element; kept between mounts so search references stay valid. */
  body: HTMLElement;
  /** Plain text, for search and for estimating the reading length. */
  text: string;
}

export interface BookOutlineEntry {
  id: string;
  label: string;
  depth: number;
  /** The chapter index within `chapters`. */
  chapter: number;
  /** An anchor inside the chapter, if the table of contents names one. */
  anchor: string | null;
}

export interface Book {
  title: string;
  author: string;
  language: string;
  /** The blob URL of the cover, when the book has one. */
  cover: string | null;
  chapters: BookChapter[];
  outline: BookOutlineEntry[];
  /** What the view does not reproduce — shown in the reading room. */
  notes: string[];
  /** Releases the images' blob URLs. Without this a book leaks memory on close. */
  release(): void;
}

/* ── paths ───────────────────────────────────────────────────────────── */

function dirname(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash === -1 ? '' : path.slice(0, slash);
}

/** Resolves a relative path inside the archive; ZIP has no `..`, so we resolve them ourselves. */
function resolvePath(base: string, href: string): string {
  const raw = href.split('#')[0] ?? '';
  if (!raw) return base;
  if (raw.startsWith('/')) return raw.slice(1);

  const parts = base ? base.split('/') : [];
  for (const segment of raw.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') parts.pop();
    else parts.push(segment);
  }
  return parts.join('/');
}

function anchorOf(href: string): string | null {
  const hash = href.indexOf('#');
  return hash === -1 ? null : href.slice(hash + 1);
}

/* ── XML ─────────────────────────────────────────────────────────────── */

function parseXml(source: string): Document {
  const doc = new DOMParser().parseFromString(source, 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error(t('Invalid XML inside the archive.'));
  return doc;
}

/**
 * Lookup by local name. EPUB mixes namespaces (`opf:`, `dc:`, none at all), and
 * `querySelector` with a prefix does not work reliably in an XML document.
 */
function byTag(root: ParentNode, local: string): Element[] {
  return [...root.querySelectorAll('*')].filter((el) => el.localName === local);
}

function firstTag(root: ParentNode, local: string): Element | null {
  return byTag(root, local)[0] ?? null;
}

/* ── manifest ────────────────────────────────────────────────────────── */

interface ManifestItem {
  id: string;
  path: string;
  mediaType: string;
  properties: string;
}

const IMAGE_TYPES = /^image\//;

function findOpfPath(files: Record<string, Uint8Array>): string {
  const container = files['META-INF/container.xml'];
  if (container) {
    const rootfile = firstTag(parseXml(strFromU8(container)), 'rootfile');
    const full = rootfile?.getAttribute('full-path');
    if (full) return full;
  }
  // Some books have no valid container; the OPF is unique by extension anyway.
  const guess = Object.keys(files).find((name) => name.toLowerCase().endsWith('.opf'));
  if (!guess) throw new Error(t('The archive has no OPF file — this is not an EPUB book.'));
  return guess;
}

/* ── kazalo ──────────────────────────────────────────────────────────── */

interface RawOutline {
  label: string;
  href: string;
  depth: number;
}

/** EPUB 3: the navigation document with a nested `<ol>`. */
function readNav(doc: Document, base: string): RawOutline[] {
  const navs = byTag(doc, 'nav');
  const toc =
    navs.find((nav) => (nav.getAttribute('epub:type') ?? nav.getAttribute('type')) === 'toc') ??
    navs[0];
  if (!toc) return [];

  const out: RawOutline[] = [];
  const walk = (list: Element, depth: number) => {
    for (const li of [...list.children].filter((el) => el.localName === 'li')) {
      const link = [...li.children].find((el) => el.localName === 'a' || el.localName === 'span');
      const href = link?.getAttribute('href');
      if (link && href) {
        out.push({ label: (link.textContent ?? '').trim(), href: resolveHref(base, href), depth });
      }
      const nested = [...li.children].find((el) => el.localName === 'ol' || el.localName === 'ul');
      if (nested) walk(nested, depth + 1);
    }
  };

  const root = [...toc.children].find((el) => el.localName === 'ol' || el.localName === 'ul');
  if (root) walk(root, 0);
  return out;
}

/** EPUB 2: NCX s `navPoint` stablom. */
function readNcx(doc: Document, base: string): RawOutline[] {
  const map = firstTag(doc, 'navMap');
  if (!map) return [];

  const out: RawOutline[] = [];
  const walk = (parent: Element, depth: number) => {
    for (const point of [...parent.children].filter((el) => el.localName === 'navPoint')) {
      const label = [...point.children].find((el) => el.localName === 'navLabel');
      const content = [...point.children].find((el) => el.localName === 'content');
      const href = content?.getAttribute('src');
      if (href) {
        out.push({ label: (label?.textContent ?? '').trim(), href: resolveHref(base, href), depth });
      }
      walk(point, depth + 1);
    }
  };

  walk(map, 0);
  return out;
}

/** Keeps the anchor but normalises the path — a TOC targets `chapter.xhtml#s3`. */
function resolveHref(base: string, href: string): string {
  const anchor = anchorOf(href);
  const path = resolvePath(base, href);
  return anchor ? `${path}#${anchor}` : path;
}

/* ── chapter content ─────────────────────────────────────────────────── */

/** Attributes a page fetches by, whatever element they are on. */
const FETCHES = new Set(['src', 'srcset', 'href', 'background', 'poster', 'data', 'lowsrc', 'dynsrc', 'action', 'formaction', 'ping']);

/**
 * SVG attributes whose value can be a `url(…)`, in more ways than a pattern can know:
 * escaped, quoted, `image-set(…)` with no `url` in it at all (the review of card 729).
 * A value stays only as a colour or a reference into the page, `url(#gradient)`;
 * anything else with a parenthesis or a backslash in it goes.
 */
const REFERS = new Set(['fill', 'stroke', 'mask', 'clip-path', 'marker-start', 'marker-mid', 'marker-end', 'filter', 'color-profile']);
const LOCAL = /url\(\s*(['"]?)#[^'"()\\\s]*\1\s*\)/gi;
const COLOUR = /\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(/gi;

/**
 * XHTML → safe, self-contained DOM.
 *
 * Images are rewritten to blob URLs; missing ones are removed rather than left
 * as a broken icon. Internal links keep their destination in `data-link`, so the
 * reading room can jump to a chapter without navigating the window.
 */
function buildBody(
  source: string,
  chapterPath: string,
  blobs: Map<string, string>,
): { body: HTMLElement; text: string } {
  let parsed: Document;
  try {
    parsed = new DOMParser().parseFromString(source, 'application/xhtml+xml');
    if (parsed.querySelector('parsererror')) throw new Error('xhtml');
  } catch {
    // Books in the wild are not always valid XHTML; the HTML parser is forgiving.
    parsed = new DOMParser().parseFromString(source, 'text/html');
  }

  const fragment = DOMPurify.sanitize(parsed.body?.innerHTML ?? '', {
    RETURN_DOM_FRAGMENT: true,
    ADD_ATTR: ['epub:type', 'target'],
    // A template's content is a document of its own, which none of the loops below go into.
    // And animation, which can set any of them later; DOMPurify drops it, and so does this.
    FORBID_TAGS: ['style', 'link', 'form', 'input', 'button', 'audio', 'video', 'source', 'feImage', 'template', 'animate', 'set'],
    FORBID_ATTR: ['style', 'srcset', 'background', 'poster'],
  });

  const body = document.createElement('div');
  body.className = 'ul-book-chapter';
  const base = dirname(chapterPath);

  /* Done while the chapter is still in the document it was cleaned in, where nothing
     is fetched. Taken into this one, an image asks for its address at once, before
     any loop after it could take it out (the review of card 716, card 729). */
  // Null for a chapter that is a frameset. One of those is no reason not to open the book.
  if (fragment) {
    for (const img of [...fragment.querySelectorAll('img')]) {
      const src = img.getAttribute('src');
      const blob = src ? blobs.get(resolvePath(base, src)) : undefined;
      if (blob) img.setAttribute('src', blob);
      else img.remove();
    }

    // SVG `<image xlink:href>` — a common cover in older books.
    for (const image of [...fragment.querySelectorAll('image')]) {
      const href = image.getAttribute('href') ?? image.getAttribute('xlink:href');
      const blob = href ? blobs.get(resolvePath(base, href)) : undefined;
      if (blob) image.setAttribute('href', blob);
      else image.remove();
    }

    /* Whatever else could ask for something: an address on anything but a link, a
       picture of the book's own or a place in the page itself. */
    for (const el of [...fragment.querySelectorAll('*')]) {
      for (const { name, localName, value } of [...el.attributes]) {
        if (REFERS.has(localName) && /[\\(]/.test(value.replace(LOCAL, '').replace(COLOUR, ''))) {
          el.removeAttribute(name);
          continue;
        }
        if (!FETCHES.has(localName)) continue;
        if (localName === 'href' && el.localName === 'a') continue;
        if (localName === 'href' && value.trimStart().startsWith('#')) continue;
        if (value.startsWith('blob:') && (el.localName === 'img' || el.localName === 'image')) continue;
        el.removeAttribute(name);
      }
    }
    body.appendChild(fragment);
  }

  for (const link of [...body.querySelectorAll('a[href]')]) {
    const href = link.getAttribute('href') ?? '';
    if (/^[a-z][a-z0-9+.-]*:/i.test(href)) {
      link.setAttribute('target', '_blank');
      link.setAttribute('rel', 'noopener noreferrer');
      continue;
    }
    link.setAttribute('data-link', resolveHref(base, href));
    link.removeAttribute('href');
  }

  return { body, text: (body.textContent ?? '').replace(/\s+/g, ' ').trim() };
}

function titleOf(body: HTMLElement, fallback: string): string {
  const heading = body.querySelector('h1, h2, h3, h4, h5, h6');
  const text = (heading?.textContent ?? '').replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, 120) : fallback;
}

/* ── opening ─────────────────────────────────────────────────────────── */

/**
 * The bounds an archive is unpacked within, by the same walk as an Office
 * file's (`unzipWithin`, `@uleditor/archive`; cards 528, 529). Not its sizes:
 * every chapter of a book goes to the DOM, so a part stays at what the DOM
 * may take, where a worksheet's need not (card 530).
 */
export const MOST_PART_BYTES = 64 * 1024 * 1024;
export const MOST_ARCHIVE_BYTES = 128 * 1024 * 1024;
const MOST_PARTS = 10_000;

export function openEpub(bytes: Uint8Array): Book {
  let files: Record<string, Uint8Array>;
  try {
    files = unzipWithin(bytes, { part: MOST_PART_BYTES, archive: MOST_ARCHIVE_BYTES, parts: MOST_PARTS });
  } catch (err) {
    if (err instanceof ArchiveTooLarge) {
      throw new Error(t('This file would unpack to more than this program opens at once, so it is not opened.'));
    }
    if (err instanceof ArchiveTooSlow) throw new Error(t('This file takes too long to unpack, so it is not opened.'));
    /* Whatever else: fflate's own words ("invalid block type") mean
       nothing to a reader. */
    throw new Error(t('This is not a valid book — it is probably damaged or incompletely downloaded.'));
  }

  // DRM is not circumvented. Better to say so at once than to display mush.
  if (files['META-INF/encryption.xml']) {
    throw new Error(
      t('The book is DRM-protected, so its content cannot be read. ulEditor deliberately does not circumvent protection.'),
    );
  }

  const opfPath = findOpfPath(files);
  const opfDir = dirname(opfPath);
  const opfBytes = files[opfPath];
  if (!opfBytes) throw new Error(t('The OPF file {path} is missing from the archive.', { path: opfPath }));
  const opf = parseXml(strFromU8(opfBytes));

  const metadata = firstTag(opf, 'metadata');
  const meta = (local: string): string => {
    if (!metadata) return '';
    const el = byTag(metadata, local)[0];
    return (el?.textContent ?? '').trim();
  };

  const items = new Map<string, ManifestItem>();
  const manifest = firstTag(opf, 'manifest');
  if (manifest) {
    for (const el of byTag(manifest, 'item')) {
      const id = el.getAttribute('id');
      const href = el.getAttribute('href');
      if (!id || !href) continue;
      items.set(id, {
        id,
        path: resolvePath(opfDir, href),
        mediaType: el.getAttribute('media-type') ?? '',
        properties: el.getAttribute('properties') ?? '',
      });
    }
  }

  /* Images into blob URLs — the only assets we take out of the book. */
  const blobs = new Map<string, string>();
  for (const item of items.values()) {
    if (!IMAGE_TYPES.test(item.mediaType)) continue;
    const data = files[item.path];
    if (!data) continue;
    const copy = new Uint8Array(data.length);
    copy.set(data);
    blobs.set(item.path, URL.createObjectURL(new Blob([copy], { type: item.mediaType })));
  }

  /* The reading order. */
  const spine = firstTag(opf, 'spine');
  const order: ManifestItem[] = [];
  if (spine) {
    for (const ref of byTag(spine, 'itemref')) {
      const item = items.get(ref.getAttribute('idref') ?? '');
      if (item && files[item.path]) order.push(item);
    }
  }
  if (order.length === 0) {
    throw new Error(t('The book has no chapters in its reading order (spine).'));
  }

  const chapters: BookChapter[] = order.map((item, index) => {
    const data = files[item.path]!;
    const { body, text } = buildBody(strFromU8(data), item.path, blobs);
    return {
      id: item.id,
      href: item.path,
      title: titleOf(body, `${t('Chapter')} ${index + 1}`),
      body,
      text,
    };
  });

  /* The table of contents — EPUB 3 nav, then EPUB 2 NCX, then the chapters as they are. */
  const byPath = new Map(chapters.map((c, index) => [c.href, index]));
  let raw: RawOutline[] = [];

  const navItem = [...items.values()].find((item) => item.properties.split(/\s+/).includes('nav'));
  const navBytes = navItem ? files[navItem.path] : undefined;
  if (navItem && navBytes) {
    try {
      raw = readNav(parseXml(strFromU8(navBytes)), dirname(navItem.path));
    } catch {
      raw = [];
    }
  }

  if (raw.length === 0) {
    const ncxItem = items.get(spine?.getAttribute('toc') ?? '');
    const ncxBytes = ncxItem ? files[ncxItem.path] : undefined;
    if (ncxItem && ncxBytes) {
      try {
        raw = readNcx(parseXml(strFromU8(ncxBytes)), dirname(ncxItem.path));
      } catch {
        raw = [];
      }
    }
  }

  const outline: BookOutlineEntry[] = [];
  for (const entry of raw) {
    const path = entry.href.split('#')[0] ?? '';
    const chapter = byPath.get(path);
    if (chapter === undefined) continue;
    outline.push({
      id: `toc-${outline.length}`,
      label: entry.label || chapters[chapter]!.title,
      depth: Math.min(entry.depth, 3),
      chapter,
      anchor: anchorOf(entry.href),
    });
  }

  if (outline.length === 0) {
    chapters.forEach((chapter, index) => {
      outline.push({ id: `toc-${index}`, label: chapter.title, depth: 0, chapter: index, anchor: null });
    });
  }

  /* Naslovnica. */
  const coverId =
    byTag(opf, 'meta')
      .find((el) => el.getAttribute('name') === 'cover')
      ?.getAttribute('content') ?? '';
  const coverItem =
    items.get(coverId) ??
    [...items.values()].find((item) => item.properties.split(/\s+/).includes('cover-image'));
  const cover = coverItem ? (blobs.get(coverItem.path) ?? null) : null;

  /* What the view does not reproduce. */
  const notes: string[] = [];
  if ([...items.values()].some((item) => item.mediaType === 'text/css')) {
    notes.push('Publisher stylesheets are not applied — the text uses the reader typography.');
  }
  if ([...items.values()].some((item) => item.mediaType.startsWith('font/') || /font/.test(item.mediaType))) {
    notes.push('Embedded fonts are not loaded.');
  }
  if ([...items.values()].some((item) => /^(audio|video)\//.test(item.mediaType))) {
    notes.push('Audio and video content is not shown.');
  }

  return {
    title: meta('title') || t('Untitled'),
    author: meta('creator'),
    language: meta('language'),
    cover,
    chapters,
    outline,
    notes,
    release: () => {
      for (const url of blobs.values()) URL.revokeObjectURL(url);
      blobs.clear();
    },
  };
}

/** The average reading speed the time-left estimate relies on. */
export const WORDS_PER_MINUTE = 220;
