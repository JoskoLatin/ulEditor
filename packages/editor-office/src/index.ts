/**
 * Office documents — Word, Excel and OpenDocument.
 *
 * This is the item that makes the "everything in one place" thesis hold as early
 * as v0.1: without it ulEditor opens code, text and PDF, but a `.docx` from an
 * email attachment still needs another program.
 *
 * Each editor declares exactly what it can do to the file it opened, and no
 * more. Word text is rewritten a run at a time, straight into the archive it
 * came from; OpenDocument text a stretch of characters at a time, and Excel and
 * OpenDocument cells one cell at a time, all into the file they were read from.
 * The old binary `.xls` has no seam to cut into, so its save is a conversion
 * into a new `.xlsx` beside the original — declared as `edit` because the cells
 * genuinely are editable, with the cost named before the first write. The old
 * binary `.doc` and Rich Text have neither a seam nor a conversion, and declare
 * no `edit` at all.
 *
 * The full editors of phase 2 (ProseMirror for Word, Univer for Excel) change
 * how much can be done, not this rule about saying so.
 *
 * One editor drives all three document formats and one drives all four
 * spreadsheet ones. What a save costs is the format's own business, and it is
 * settled behind [`Preview.source`](./docx.ts) — the editor above it asks for
 * the file with these rewrites in it and never asks which format it is looking
 * at.
 */

import {
  Emitter,
  plainPayload,
  type ClipboardPayload,
  type DocumentHandle,
  type EditorHost,
  type EditorInstance,
  type EditorProvider,
  type FindQuery,
  type FindResult,
  type ReadingOptions,
  type ReadingSession,
  type SavePlan,
  type SaveResult,
  type SaveTarget,
  type WriteOptions,
} from '@uleditor/plugin-sdk';

import { PagedFlow, headingOutline, showHit, textNodesOf, wordCount } from '@uleditor/reader-core';
import { t } from '@uleditor/i18n';

import {
  renderDocx,
  type DividedPiece,
  type NewParagraph,
  type MergedCells,
  type NewTableRow,
  type ParagraphSeam,
  type Preview,
} from './docx.js';
import { applyCellEdits, findCells, typedKind, writeXlsx } from './xlsx-edit.js';
import { readText, type Archive } from './ooxml.js';
import { readOds, readOdt } from './odf.js';
import { applyOdsEdits, odsWritable, type OdsEdit } from './ods-edit.js';
import { writeOdf } from './odf-package.js';
import { readDoc } from './doc.js';
import { readRtf } from './rtf.js';
import { readXls } from './xls.js';
import { buildXlsx, convertedName } from './xlsx-write.js';
import { arrayAt, columnName, readXlsx, type Sheet, type Workbook } from './xlsx.js';
import { recalculateBook, type Recalculation } from './formula.js';
import { SheetGrid, shownFormula, type GridCell } from './sheet-grid.js';
import { outsideOf, type CellLink } from './sheet-links.js';

export { renderDocx } from './docx.js';
export { columnName, readXlsx } from './xlsx.js';
export { SheetGrid } from './sheet-grid.js';
export type { Preview } from './docx.js';
export type { Sheet, Workbook } from './xlsx.js';

/* ── shared ──────────────────────────────────────────────────────────── */

/**
 * The bar that states what may be done with the document and what the view does
 * not show.
 *
 * The scope has to be written down before the user presses `Ctrl+S`, not after:
 * in Word the text can be rewritten, but the layout, the styles and everything
 * else stay as they are.
 */
function buildNotes(notes: string[], headline: string): HTMLElement {
  const bar = document.createElement('div');
  bar.className = 'ul-office-notes';

  const label = document.createElement('strong');
  label.textContent = headline;
  bar.appendChild(label);

  const list = document.createElement('ul');
  for (const note of notes) {
    const li = document.createElement('li');
    li.textContent = t(note);
    list.appendChild(li);
  }
  bar.appendChild(list);

  const close = document.createElement('button');
  close.type = 'button';
  close.textContent = t('OK');
  close.addEventListener('click', () => bar.remove());
  bar.appendChild(close);

  return bar;
}

/** Search over the displayed text — the same procedure for Word and for a spreadsheet. */
function searchIn(
  root: HTMLElement,
  query: FindQuery,
  labelOf: (node: Text) => string,
  reveal: (node: Text, range: Range) => void,
): FindResult[] {
  if (!query.query) return [];

  const needle = query.caseSensitive ? query.query : query.query.toLowerCase();
  const results: FindResult[] = [];

  for (const node of textNodesOf(root)) {
    /* Text inside a paragraph the plan has removed is text the saved file will
       not contain; a search that found it would scroll to a node with no box. */
    if (node.parentElement?.closest('.is-removed, .is-joined')) continue;
    const value = node.nodeValue ?? '';
    const haystack = query.caseSensitive ? value : value.toLowerCase();

    let from = 0;
    while (results.length < 500) {
      const at = haystack.indexOf(needle, from);
      if (at === -1) break;
      const to = at + needle.length;

      results.push({
        label: labelOf(node),
        preview: value.slice(Math.max(0, at - 40), to + 40).replace(/\s+/g, ' ').trim(),
        reveal: () => {
          const range = document.createRange();
          range.setStart(node, at);
          range.setEnd(node, Math.min(to, value.length));
          showHit(range);
          reveal(node, range);
        },
      });
      from = to;
    }
    if (results.length >= 500) break;
  }

  return results;
}

/* ── Word ────────────────────────────────────────────────────────────── */

/** Everything an undo has to put back: the rewrites and the whole plan, together. */
interface Snapshot {
  edits: Map<number, string>;
  steps: NewParagraph[];
  /** Ordinals of the file's own paragraphs the plan removes. */
  removed: number[];
  /** The pieces of text Enter divided, each with its parts. */
  cuts: [number, string[]][];
  /** Ordinals of the file's own paragraphs joined with the next one the plan keeps. */
  joins: number[];
  /** The rows the plan adds to the file's tables, each after a row of the file. */
  rows: NewTableRow[];
  /** The runs of cells the plan merges across, each in a row of the file. */
  merges: MergedCells[];
}

/**
 * What a piece of text being typed into stands for, resolved when the typing
 * begins — while the numbering on the page is still the numbering the plan
 * was drawn with.
 */
type Typing =
  | { kind: 'run'; run: number }
  | { kind: 'part'; run: number; part: number }
  | { kind: 'step'; step: NewParagraph }
  | { kind: 'cell'; row: NewTableRow; cell: number };

/** Where the caret goes once a join is written down — looked for again after the redraw. */
interface Caret {
  element: () => HTMLElement | null;
  at: number | 'start' | 'end';
}

/** A join decided on: the sentence saying why not, or the change to make once the typing is written down. */
type Joining = { refusal: string } | { apply: () => { caret: Caret | null; status: string | null } };

/** Every text node inside a node, in document order. */
function textsIn(node: Node): Text[] {
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
  const out: Text[] = [];
  for (let next = walker.nextNode(); next; next = walker.nextNode()) out.push(next as Text);
  return out;
}

/**
 * Puts text into a run's element without taking its formatting with it.
 *
 * A run is drawn as its text inside the elements its formatting became —
 * `<strong>`, `<em>` — so assigning `textContent` to the run's own element
 * would draw it plain from then on. The text goes into the first text node
 * wherever the wrappers put it, and whatever typing left beside it — a second
 * text node, a `<br>` — goes.
 */
function setRunText(element: HTMLElement, text: string): void {
  for (const br of [...element.querySelectorAll('br')]) br.remove();
  const [first, ...rest] = textsIn(element);
  for (const extra of rest) extra.remove();
  if (first) {
    first.data = text;
    return;
  }
  let inner: Element = element;
  while (inner.firstElementChild) inner = inner.firstElementChild;
  inner.appendChild(document.createTextNode(text));
}

/**
 * How many characters stand before the caret in an element being typed into;
 * `null` when the caret is elsewhere, or when text is selected instead.
 */
function caretOffset(target: HTMLElement): number | null {
  const selection = document.getSelection();
  if (!selection || selection.rangeCount === 0 || !selection.isCollapsed) return null;
  const at = selection.getRangeAt(0);
  if (!target.contains(at.startContainer)) return null;
  const before = document.createRange();
  before.selectNodeContents(target);
  before.setEnd(at.startContainer, at.startOffset);
  return before.toString().length;
}

/** Where the selection starts and ends in an element's text, if it is in it. */
function selectionIn(target: HTMLElement): [number, number] | null {
  const selection = document.getSelection();
  if (!selection || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  if (!target.contains(range.startContainer) || !target.contains(range.endContainer)) return null;
  const upTo = (node: Node, offset: number) => {
    const before = document.createRange();
    before.selectNodeContents(target);
    before.setEnd(node, offset);
    return before.toString().length;
  };
  return [upTo(range.startContainer, range.startOffset), upTo(range.endContainer, range.endOffset)];
}

/**
 * Whether a paragraph holds anything besides one of its pieces of text, on
 * one side of it — text, or a picture or a break with none.
 */
function holdsBesides(block: HTMLElement, target: HTMLElement, side: 'before' | 'after'): boolean {
  const range = document.createRange();
  range.selectNodeContents(block);
  if (side === 'before') range.setEndBefore(target);
  else range.setStartAfter(target);
  const rest = range.cloneContents();
  return (rest.textContent ?? '').length > 0 || rest.querySelector('img, svg, br, canvas, video, object') !== null;
}

/** Whether a line shows nothing at all — no text, and no picture or break either. */
function blank(line: HTMLElement): boolean {
  return (line.textContent ?? '').length === 0 && line.querySelector('img, svg, br, canvas, video, object') === null;
}

/** Puts the caret this many characters into an element's text. */
function placeCaret(element: HTMLElement, offset: number): void {
  let left = offset;
  for (const text of textsIn(element)) {
    if (left <= text.length) {
      document.getSelection()?.collapse(text, left);
      return;
    }
    left -= text.length;
  }
  const texts = textsIn(element);
  const last = texts[texts.length - 1];
  document.getSelection()?.collapse(last ?? element, last ? last.length : 0);
}

/**
 * One editor for every document this program can draw as paragraphs.
 *
 * It was written for Word and named for it, and then a `.doc`, an `.odt` and an
 * `.rtf` arrived in it — four formats that agree on nothing below the seam they
 * are read through. Two of them can be written back into, and the difference
 * between them lives entirely in `Preview.source`: this class asks for the file
 * with its rewrites in it and never asks which format that file is.
 */
class DocumentPreviewEditor implements EditorInstance {
  #root: HTMLElement | null = null;
  #view: HTMLElement | null = null;
  #flow: PagedFlow | null = null;
  #reading = false;
  #words: number;

  /** The rewritten runs: ordinal in the document → new text. */
  #edits = new Map<number, string>();
  /**
   * The paragraphs that are not in the file yet.
   *
   * A plan, in the sense [`editor-pdf`](../../editor-pdf/src/document.ts) means
   * it: nothing is applied until a save, and a save applies the whole of it to
   * the file as it was opened. So it outlives the save it was written by, and a
   * person can still take back a paragraph they added ten minutes ago.
   */
  #steps: NewParagraph[] = [];
  /**
   * The file's own paragraphs the plan takes away, by their ordinals.
   *
   * The same kind of plan as `#steps`, in the other direction: the paragraph
   * stays in the file until a save, its element stays in the view — hidden, so
   * it can go on anchoring any new paragraphs drawn after it — and every save
   * applies the whole set to the file as it was opened.
   */
  #removed = new Set<number>();
  /**
   * The file's own pieces of text Enter divided: ordinal → its parts, at
   * least two, every one after the first a paragraph of its own.
   *
   * The same kind of plan again. A piece in here is not in `#edits`: its
   * text is the parts joined, and each part is retyped on its own.
   */
  #cuts = new Map<number, string[]>();
  /**
   * Each divided paragraph as it was drawn before its first division — what
   * every redraw of it starts from. Kept once taken, because an undo can
   * divide it again and the view has to be cut from the same whole.
   */
  #pristine = new Map<number, HTMLElement>();
  /**
   * The file's own paragraphs the plan joins with the next paragraph it keeps
   * — Backspace at the start of a line, Delete at the end of one. The same
   * kind of plan again: the file does not change until a save, and the view
   * moves the next paragraph's content into the line of this one, whose
   * properties the joined paragraph keeps, as Word keeps them.
   */
  #joins = new Set<number>();
  /**
   * The rows the plan adds to the file's tables, each after a row of the
   * file — Ctrl+Enter in a cell, which is what that key means one unit up.
   *
   * The same kind of plan once more: the table in the file is untouched until
   * a save, the row is drawn where the save will put it, and what is typed
   * into its cells lives here rather than in the file's runs.
   */
  #rows: NewTableRow[] = [];
  /**
   * The runs of cells the plan merges across, each in a row of the file —
   * `Ctrl+M` over cells somebody selected.
   *
   * The first change here that needs a **range** rather than a caret: every
   * gesture before it asked only where the cursor was. The same plan, all the
   * same: the table in the file is untouched until a save, the merged cell is
   * drawn as the save will write it, and `Ctrl+Z` takes it back.
   */
  #merges: MergedCells[] = [];
  /** The joins the last redraw made: second paragraph → the one it was joined onto. */
  #joinedInto = new Map<number, number>();
  /**
   * The paragraph of the file each run of the body stands in, and the body's
   * paragraphs in the order they stand — read once, from the view as it was
   * drawn, because a join moves runs into another paragraph's element and a
   * question asked of the page afterwards would be answered by where they
   * are drawn, not by where they are.
   */
  #home = new Map<number, number>();
  #order: number[] = [];
  #undoStack: Snapshot[] = [];
  #redoStack: Snapshot[] = [];
  /** The plan as the file on disk holds it; anything else means unsaved. */
  #saved: string;
  #dirty = false;

  #dirtyEmitter = new Emitter<boolean>();
  #statusEmitter = new Emitter<string>();
  #progressEmitter = new Emitter<import('@uleditor/plugin-sdk').ReadingProgress>();
  readonly onDirtyChange = this.#dirtyEmitter.event;
  readonly onStatusChange = this.#statusEmitter.event;

  constructor(
    private readonly host: EditorHost,
    private readonly doc: DocumentHandle,
    private readonly preview: Preview,
  ) {
    this.#words = wordCount(preview.text);
    for (const paragraph of preview.body.querySelectorAll<HTMLElement>('[data-paragraph]')) {
      const index = Number(paragraph.dataset.paragraph);
      this.#order.push(index);
      for (const run of paragraph.querySelectorAll<HTMLElement>('.ul-office-run[data-run]')) {
        this.#home.set(Number(run.dataset.run), index);
      }
    }
    this.#saved = this.#key();
  }

  /* ── what is changed, and what is saved ──────────────────────────── */

  /**
   * The whole plan as one comparable string.
   *
   * The document is dirty when this differs from what was last written, which
   * is a different question from "has anything been typed": undoing back to the
   * state that was saved makes the document clean again, and saving does not
   * throw away the history that got there.
   *
   * A step with no text is left out, because a step with no text is never
   * written — an empty paragraph nobody typed into is not a change to the file.
   */
  #key(): string {
    const edits = [...this.#edits].sort((a, b) => a[0] - b[0]);
    return JSON.stringify([
      edits,
      this.#steps.filter((step) => step.text.length > 0),
      [...this.#removed].sort((a, b) => a - b),
      [...this.#cuts].sort((a, b) => a[0] - b[0]),
      [...this.#joins].sort((a, b) => a - b),
      this.#written(),
      this.#merges,
    ]);
  }

  /** The rows of the plan a save would actually write — the ones somebody typed into. */
  #written(): NewTableRow[] {
    return this.#rows.filter((row) => row.cells.some((cell) => cell.length > 0));
  }

  /**
   * The state to come back to.
   *
   * A step with nothing typed into it is left out on purpose. It is never
   * written, so it is not part of what an undo is undoing — and restoring one
   * would leave the person a one-character box on the page to find and dismiss,
   * when what they meant by undoing an insertion was the insertion.
   */
  #capture(): Snapshot {
    return {
      edits: new Map(this.#edits),
      steps: this.#steps.filter((step) => step.text.length > 0).map((step) => ({ ...step })),
      removed: [...this.#removed].sort((a, b) => a - b),
      cuts: [...this.#cuts].map(([run, parts]): [number, string[]] => [run, [...parts]]),
      joins: [...this.#joins].sort((a, b) => a - b),
      rows: this.#written().map((row) => ({ after: row.after, cells: [...row.cells] })),
      merges: this.#merges.map((merge) => ({ ...merge })),
    };
  }

  mount(container: HTMLElement): void {
    const root = document.createElement('div');
    root.className = 'ul-office ul-read';
    root.tabIndex = 0;
    root.dataset.reading = 'false';

    root.appendChild(
      buildNotes(
        this.preview.notes,
        /* No seam to write into means no promise of writing. The reading room,
           the outline and the search are the same either way. */
        this.preview.source
          ? this.preview.source.paragraphs
            ? this.preview.source.rows && !this.preview.source.rows.mergeRefusalAt
              ? t(
                  'Text can be retyped — double-click it. Enter while typing splits the paragraph at the cursor, or starts a new one at its end; Backspace at the start of a line joins it to the one above, Delete at the end to the one below; Ctrl+Shift+Backspace removes the paragraph the cursor is in, and Ctrl+Enter in a table adds a row below. Layout and styles stay as they are.',
                )
              : this.preview.source.rows
              ? t(
                  'Text can be retyped — double-click it. Enter while typing splits the paragraph at the cursor, or starts a new one at its end; Backspace at the start of a line joins it to the one above, Delete at the end to the one below; Ctrl+Shift+Backspace removes the paragraph the cursor is in, and Ctrl+Enter in a table adds a row below and Ctrl+M merges the cells you select. Layout and styles stay as they are.',
                )
              : t(
                  'Text can be retyped — double-click it. Enter while typing splits the paragraph at the cursor, or starts a new one at its end; Backspace at the start of a line joins it to the one above, Delete at the end to the one below; Ctrl+Shift+Backspace removes the paragraph the cursor is in. Layout and styles stay as they are.',
                )
            : t('Text can be retyped — double-click it. Layout and styles stay as they are.')
          : t('This document is shown, not edited — it opens for reading and searching.'),
      ),
    );

    const view = document.createElement('div');
    view.className = 'ul-read-view ul-office-view';

    const flow = document.createElement('article');
    flow.className = 'ul-read-flow';
    flow.appendChild(this.preview.body);
    view.appendChild(flow);

    for (const side of ['prev', 'next'] as const) {
      const edge = document.createElement('button');
      edge.type = 'button';
      edge.className = `ul-read-edge ${side}`;
      edge.setAttribute('aria-label', side === 'prev' ? t('Previous page') : t('Next page'));
      edge.addEventListener('click', () => this.#flow?.page(side === 'prev' ? -1 : 1));
      view.appendChild(edge);
    }

    root.appendChild(view);
    container.appendChild(root);

    this.#root = root;
    this.#view = view;
    this.#flow = new PagedFlow({
      view,
      flow,
      words: this.#words,
      onProgress: (progress) => {
        this.#progressEmitter.fire(progress);
        this.#statusEmitter.fire(
          this.#reading
            ? `${progress.label} · ${t('~{n} min left', { n: progress.minutesLeft ?? 0 })}`
            : t('{words} words · ~{minutes} min read', {
                words: this.#words,
                minutes: progress.minutesLeft ?? 0,
              }),
        );
      },
    });

    root.addEventListener('dblclick', this.#onDoubleClick);
    this.#emitDirty();
  }

  unmount(): void {
    this.#root?.removeEventListener('dblclick', this.#onDoubleClick);
    this.#flow?.destroy();
    this.#flow = null;
    showHit(null);
    this.#root?.remove();
    this.#root = null;
    this.#view = null;
    this.preview.release();
  }

  /* ── editing the text ────────────────────────────────────────────── */

  /**
   * A double-click opens **a single run** — a piece of text with one formatting.
   *
   * Why a run and not a paragraph: a paragraph often holds a dozen of them, so
   * rewriting a whole paragraph would require the program to guess which
   * formatting applies to which new letter. A run is rewritten without a single
   * such decision.
   *
   * A single click stays free for selecting text while reading.
   */
  #onDoubleClick = (event: MouseEvent): void => {
    if (!this.preview.source) return;
    const target = (event.target as HTMLElement | null)?.closest('.ul-office-run');
    if (!(target instanceof HTMLElement) || target.isContentEditable) return;

    event.preventDefault();
    const typing = this.#typingOf(target);
    if (typing) this.#openForTyping(target, typing);
  };

  /**
   * Which piece of text an element stands for. Resolved when the typing
   * begins, not when the caret leaves — by then an undo may have rebuilt
   * every node of the plan under it.
   */
  #typingOf(target: HTMLElement): Typing | null {
    const cell = target.closest<HTMLElement>('[data-cell]');
    const inRow = cell?.closest<HTMLElement>('[data-new-row]');
    if (cell && inRow) {
      const row = this.#rows[Number(inRow.dataset.newRow)];
      return row ? { kind: 'cell', row, cell: Number(cell.dataset.cell) } : null;
    }

    const added = target.closest<HTMLElement>('[data-new]');
    if (added) {
      const step = this.#steps[Number(added.dataset.new)];
      return step ? { kind: 'step', step } : null;
    }
    if (target.dataset.partOf !== undefined) {
      return { kind: 'part', run: Number(target.dataset.partOf), part: Number(target.dataset.part) };
    }
    if (target.dataset.run === undefined) return null;
    const run = Number(target.dataset.run);
    return this.#cuts.has(run) ? { kind: 'part', run, part: 0 } : { kind: 'run', run };
  }

  /**
   * Opens one piece of text for typing — a run of the file, a part of one
   * Enter divided, or a paragraph only the plan has.
   *
   * They differ in one place: where the typed text is written down when the
   * caret leaves. A piece opens with all its text selected, which is how a
   * double-click has always opened it; the part a split just made opens with
   * the caret at its start, which is where Enter leaves it everywhere else a
   * person types; and a piece a join reopens, with the caret where the two
   * lines met.
   */
  #openForTyping(target: HTMLElement, typing: Typing, caret: 'all' | 'start' | 'end' | number = 'all'): void {
    const before = target.textContent ?? '';

    target.contentEditable = 'plaintext-only';
    target.focus();
    if (caret === 'all') document.getSelection()?.selectAllChildren(target);
    else placeCaret(target, caret === 'start' ? 0 : caret === 'end' ? before.length : caret);

    const finish = () => {
      target.removeEventListener('blur', finish);
      target.removeEventListener('keydown', onKey);
      target.removeEventListener('paste', onPaste);
      target.contentEditable = 'false';

      /*
       * A browser writing into a `contenteditable` turns a space it thinks might
       * collapse into a non-breaking one — U+00A0, a different character, which
       * would be written into the document as itself. Where the text held none
       * to begin with, none came from the person typing either.
       */
      const typed = target.textContent ?? '';
      const after = before.includes('\u00A0') ? typed : typed.replace(/\u00A0/g, ' ');

      if (typing.kind === 'step') this.#recordStep(typing.step, after);
      else if (typing.kind === 'cell') this.#recordCell(typing.row, typing.cell, after);
      else if (typing.kind === 'part') this.#recordPart(typing.run, typing.part, after, target);
      else if (after !== before) this.#record(typing.run, after);
    };

    const onKey = (key: KeyboardEvent) => {
      if (key.key === 'Escape') {
        key.stopPropagation();
        target.textContent = before;
        target.blur();
        return;
      }
      /*
       * Enter at a caret begins a new paragraph, the way it does everywhere
       * else a person types — the paragraph split where the caret stands, or
       * a new one begun after it. Where that is not a question this piece can
       * be asked, it keeps the meaning it had here before: done. That is so
       * with text selected, which is how every piece opens — a double-click
       * and Enter changes nothing, as it never did; in a format with nothing
       * to say about paragraphs; and in a table cell.
       */
      if (key.key === 'Enter') {
        key.preventDefault();
        const plain = !key.shiftKey && !key.ctrlKey && !key.altKey && !key.metaKey;
        if (plain && this.#enter(target, typing)) return;
        target.blur();
        return;
      }
      /*
       * Backspace at the very start of a line, and Delete at the very end of
       * one, join it with its neighbour — anywhere short of a line's edge the
       * browser deletes a character, as it always has.
       */
      if ((key.key === 'Backspace' || key.key === 'Delete') && !key.shiftKey && !key.ctrlKey && !key.altKey && !key.metaKey) {
        if (this.#edge(target, typing, key.key === 'Backspace' ? 'start' : 'end')) key.preventDefault();
      }
    };

    /* One line is the browser's to paste, and it does it right. Several are
       not: see `#pasteLines`. */
    const onPaste = (event: ClipboardEvent) => {
      const text = event.clipboardData?.getData('text/plain') ?? '';
      if (!/[\r\n]/.test(text)) return;
      event.preventDefault();
      this.#pasteLines(target, typing, text.replace(/\r\n?/g, '\n'));
    };

    target.addEventListener('blur', finish);
    target.addEventListener('keydown', onKey);
    target.addEventListener('paste', onPaste);
  }

  /**
   * A paste of several lines into the text being typed.
   *
   * The browser puts the line breaks into the text as characters, and a line
   * break inside a run is not a new line in either format this writes: Word
   * shows it as a space and OpenDocument folds it away. The lines were on the
   * screen and gone from the saved file. Where the paragraph can be divided
   * here, each line becomes a paragraph of its own, the way Enter makes them,
   * in one step that Ctrl+Z takes back. Where it cannot — an OpenDocument
   * text, a table cell, a paragraph this format will not divide — the lines are
   * joined with a space, and the status bar says so.
   */
  #pasteLines(target: HTMLElement, typing: Typing, text: string): void {
    const lines = text.split('\n');
    const current = target.textContent ?? '';
    const [start, end] = selectionIn(target) ?? [current.length, current.length];
    const seam = this.preview.source?.paragraphs;
    const divisible =
      !!seam && typing.kind !== 'cell' && (typing.kind === 'step' || !seam.divisionRefusalAt(typing.run));

    if (!divisible) {
      const joined = lines.join(' ');
      target.textContent = current.slice(0, start) + joined + current.slice(end);
      placeCaret(target, start + joined.length);
      this.#statusEmitter.fire(t('The pasted lines were joined into one: a new paragraph cannot be started here.'));
      return;
    }

    /* What was selected goes, and what was typed is written down first, by
       the ordinary path — as Enter does — so that Ctrl+Z takes back the
       paste and leaves the typing. */
    target.textContent = current.slice(0, start) + current.slice(end);
    target.blur();
    if (this.#divideInto(typing, start, lines)) {
      this.#statusEmitter.fire(t('{n} paragraphs pasted — Ctrl+Z takes them back.', { n: lines.length }));
    }
  }

  #record(index: number, text: string): void {
    this.#undoStack.push(this.#capture());
    this.#redoStack = [];
    this.#edits.set(index, text);
    this.#emitDirty();
  }

  /* ── Enter ───────────────────────────────────────────────────────── */

  /**
   * Enter at a caret: the paragraph split there, a new one begun after it, or
   * a sentence saying why neither — asked before anything moves, so a refusal
   * leaves the person typing where they were. `false` hands the key back to
   * mean "done".
   */
  #enter(target: HTMLElement, typing: Typing): boolean {
    const seam = this.preview.source?.paragraphs;
    const offset = caretOffset(target);
    const block = target.closest<HTMLElement>('[data-paragraph], [data-piece-of], [data-new]');
    /* A cell of a row the plan added is not a line of the document: it is one
       cell of one row, and the keys keep the meaning the browser gives them. */
    if (typing.kind === 'cell' || !seam || offset === null || !block) return false;

    const text = target.textContent ?? '';
    const before = offset > 0 || holdsBesides(block, target, 'before');
    const after = offset < text.length || holdsBesides(block, target, 'after');

    if (!before) {
      this.#statusEmitter.fire(
        t('Nothing stands before the cursor to keep in this paragraph — a new line above it starts at the end of the one before.'),
      );
      return true;
    }

    if (!after) {
      /* The end of what is written: a new paragraph after this one, the one
         Ctrl+Enter makes — its style handed on through `w:next`, as Word hands
         it on at the end of a heading, where a split mid-sentence keeps it. */
      const at = this.#insertionPoint();
      if ('refusal' in at) {
        this.#statusEmitter.fire(at.refusal);
        return true;
      }
      this.insertParagraph();
      return true;
    }

    if (typing.kind === 'run' || typing.kind === 'part') {
      const refusal = seam.divisionRefusalAt(typing.run);
      if (refusal) {
        this.#statusEmitter.fire(refusal);
        return true;
      }
    }

    /* The typing is written down first, by the ordinary path: what was typed
       is a change of its own, and the split a second one on top of it — so
       Ctrl+Z takes back the split and leaves the typing. */
    target.blur();
    this.#divide(typing, offset);
    return true;
  }

  /** Divides a piece of text at an offset: the first part stays, the rest begins a paragraph. */
  #divide(typing: Typing, offset: number): void {
    if (this.#divideInto(typing, offset, ['', ''])) {
      this.#statusEmitter.fire(t('Paragraph split — Ctrl+Z joins it back.'));
    }
  }

  /**
   * Divides the piece being typed at `offset` with `lines` between: the text
   * before the offset begins the first line, the text after it ends the last,
   * and every line is a paragraph. Enter is two empty lines; a paste is what
   * was pasted. One step in the history, whatever the number of lines.
   */
  #divideInto(typing: Typing, offset: number, lines: string[]): boolean {
    const body = this.preview.body;
    const last = lines.length - 1;
    const pieces = (text: string) =>
      lines.map((line, i) => (i === 0 ? text.slice(0, offset) : '') + line + (i === last ? text.slice(offset) : ''));

    if (typing.kind === 'step') {
      /* A paragraph only the plan has divides into paragraphs of the same
         kind: nothing of the file is involved, so there is nothing to carry. */
      const position = this.#steps.indexOf(typing.step);
      if (position === -1) return false;
      this.#undoStack.push(this.#capture());
      this.#redoStack = [];
      const [first, ...rest] = pieces(typing.step.text);
      typing.step.text = first ?? '';
      const added = rest.map((text): NewParagraph => ({ after: typing.step.after, text }));
      this.#steps.splice(position + 1, 0, ...added);
      this.#syncSteps();
      this.#emitDirty();
      const step = this.#steps[position + last];
      const fresh = body.querySelector<HTMLElement>(`[data-new="${position + last}"] .ul-office-run`);
      if (fresh && step) this.#openForTyping(fresh, { kind: 'step', step }, lines[last]!.length);
      return true;
    }

    const source = this.preview.source;
    if (!source || typing.kind === 'cell') return false;
    const run = typing.run;
    const parts = this.#cuts.get(run) ?? [this.#edits.get(run) ?? source.textOf(run)];
    const part = typing.kind === 'part' ? typing.part : 0;
    const text = parts[part];
    if (text === undefined) return false;

    /* The paragraph the run stands in, by what the view was drawn with — a
       join may have drawn it inside another paragraph's element since. What
       every redraw of that paragraph starts from is taken once, before its
       first division, now that the typing has left it. */
    const index = this.#home.get(run);
    if (index === undefined) return false;
    this.#keep(index);

    this.#undoStack.push(this.#capture());
    this.#redoStack = [];
    const next = [...parts];
    next.splice(part, 1, ...pieces(text));
    this.#cuts.set(run, next);
    this.#edits.delete(run);
    this.#syncSteps();
    this.#emitDirty();

    /* Typing goes on in the last new part, after what was put there — when
       it has text to hold a caret. A division made at the very end of a
       piece's own text, with more of the paragraph after it, leaves an empty
       part ahead of the rest; the caret is put at the start of that line
       instead. */
    const fresh = body.querySelector<HTMLElement>(`[data-part-of="${run}"][data-part="${part + last}"]`);
    if (fresh && next[part + last]!.length > 0) {
      this.#openForTyping(fresh, { kind: 'part', run, part: part + last }, lines[last]!.length);
    } else {
      const piece = fresh?.closest<HTMLElement>('[data-piece-of]');
      if (piece) document.getSelection()?.collapse(piece, 0);
      this.#root?.focus();
    }
    return true;
  }

  /**
   * What was typed into a part of a divided piece of text.
   *
   * Emptied, a part that stood as a paragraph by itself goes — the rule a step
   * keeps, for its reason: a paragraph with nothing in it is a line nobody
   * could click into again. A part sharing its paragraph with anything else
   * stays beside it, empty. When one part is all that is left, the piece is
   * whole again, and its text an ordinary rewrite.
   */
  #recordPart(run: number, part: number, text: string, element: HTMLElement): void {
    const parts = this.#cuts.get(run);
    if (!parts || parts[part] === undefined) return;

    const block = element.closest<HTMLElement>('[data-paragraph], [data-piece-of]');
    const alone =
      text.length === 0 &&
      !!block &&
      !holdsBesides(block, element, 'before') &&
      !holdsBesides(block, element, 'after');
    if (parts[part] === text && !alone) return;

    this.#undoStack.push(this.#capture());
    this.#redoStack = [];
    const next = [...parts];
    if (alone) next.splice(part, 1);
    else next[part] = text;

    if (next.length < 2) {
      this.#cuts.delete(run);
      const whole = next[0] ?? '';
      if (whole === this.preview.source?.textOf(run)) this.#edits.delete(run);
      else this.#edits.set(run, whole);
    } else {
      this.#cuts.set(run, next);
    }
    if (alone) this.#syncSteps();
    this.#emitDirty();
  }

  /* ── Backspace and Delete at the edge of a line ──────────────────── */

  /**
   * A line joined with the one before it — Backspace at its very start — or
   * with the one after it — Delete at its very end: the same boundary taken
   * away either way, as in Word.
   *
   * What the boundary is decides what the join is. Two lines Enter made of
   * one paragraph are two parts of a piece of text, and joining them takes
   * the division back. Two lines added here are two texts of the plan, and
   * joining them makes one. A line added here after a line of the file is
   * text that goes onto the end of the piece it took its formatting from. And
   * two paragraphs of the file are joined by the plan's joins — unless the
   * first shows nothing, where Word removes it and the paragraph below keeps
   * its own properties, so the plan removes it too.
   *
   * Everything is decided before the typing is written down, so a refusal
   * leaves the person typing where they were; `false` hands the key back to
   * the browser, which deletes a character.
   */
  #edge(target: HTMLElement, typing: Typing, side: 'start' | 'end'): boolean {
    const seam = this.preview.source?.paragraphs;
    const offset = caretOffset(target);
    const line = target.closest<HTMLElement>('[data-paragraph], [data-piece-of], [data-new]');
    // A cell is not a line: there is no neighbouring paragraph for it to join.
    if (typing.kind === 'cell' || !seam || offset === null || !line) return false;
    const typed = target.textContent ?? '';
    const atEdge =
      side === 'start'
        ? offset === 0 && !holdsBesides(line, target, 'before')
        : offset === typed.length && !holdsBesides(line, target, 'after');
    if (!atEdge) return false;

    const join =
      side === 'start' ? this.#joinBefore(seam, line, typing, typed) : this.#joinAfter(seam, line, typing, typed);
    if (!join) return false;
    if ('refusal' in join) {
      this.#statusEmitter.fire(join.refusal);
      return true;
    }

    /* The typing is written down first, by the ordinary path: what was typed
       is a change of its own, and the join a second one on top of it — so
       Ctrl+Z takes back the join and leaves the typing. */
    target.blur();
    const landing = join.apply();
    this.#syncSteps();
    this.#emitDirty();
    // After `#emitDirty`, which writes the ordinary status line over anything before it.
    if (landing.status) this.#statusEmitter.fire(landing.status);

    const element = landing.caret?.element() ?? null;
    const resumed = element ? this.#typingOf(element) : null;
    if (element && resumed) this.#openForTyping(element, resumed, landing.caret!.at);
    else this.#root?.focus();
    return true;
  }

  /** Backspace at the start of a line. */
  #joinBefore(seam: ParagraphSeam, line: HTMLElement, typing: Typing, typed: string): Joining | null {
    /* A line Enter made begins with the part the division gave it. */
    if (line.dataset.pieceOf !== undefined) {
      const first = line.querySelector<HTMLElement>('.ul-office-run[data-part-of]');
      return first ? this.#mergeParts(Number(first.dataset.partOf), Number(first.dataset.part) - 1, 'start') : null;
    }

    const above = this.#neighbour(line, 'before');

    if (typing.kind === 'step') {
      /* Emptied, the line added here goes by itself when the typing leaves
         it, and the caret goes to the end of the line above — Backspace in an
         empty paragraph, as anywhere. */
      if (typed.length === 0) return { apply: () => ({ caret: this.#endOf(above), status: null }) };
      if (above?.dataset.new !== undefined) {
        const upper = this.#steps[Number(above.dataset.new)];
        return upper ? this.#mergeSteps(upper, typing.step) : null;
      }
      if (above && above.tagName !== 'TABLE') return this.#continueInto(seam, above, typing.step, typed);
      return { refusal: t('Nothing stands before this paragraph to join it to.') };
    }

    if (!above) return { refusal: t('Nothing stands before this paragraph to join it to.') };
    if (above.tagName === 'TABLE') {
      return { refusal: t('A table stands between these lines — a paragraph cannot be joined across it.') };
    }
    if (above.dataset.new !== undefined) {
      return { refusal: t('A line added here cannot be joined with a paragraph the file already has.') };
    }
    return this.#joinParagraphs(seam, above, line, this.#edits, {
      element: () => this.#elementOf(typing),
      at: 'start',
    });
  }

  /** Delete at the end of a line. */
  #joinAfter(seam: ParagraphSeam, line: HTMLElement, typing: Typing, typed: string): Joining | null {
    /* A part Enter left another after: the division taken back. */
    if (typing.kind === 'part') {
      const parts = this.#cuts.get(typing.run);
      if (parts && typing.part < parts.length - 1) return this.#mergeParts(typing.run, typing.part, 'end');
    }

    const below = this.#neighbour(line, 'after');

    if (typing.kind === 'step') {
      /* Emptied, it goes by itself, and the caret goes to the start of the
         line below — Delete in an empty paragraph. */
      if (typed.length === 0) return { apply: () => ({ caret: this.#startOf(below), status: null }) };
      if (below?.dataset.new !== undefined) {
        const lower = this.#steps[Number(below.dataset.new)];
        return lower ? this.#mergeSteps(typing.step, lower) : null;
      }
      if (!below) return { refusal: t('Nothing follows this paragraph to join to it.') };
      if (below.tagName === 'TABLE') {
        return { refusal: t('A table stands between these lines — a paragraph cannot be joined across it.') };
      }
      return { refusal: t('A line added here cannot be joined with a paragraph the file already has.') };
    }

    if (!below) return { refusal: t('Nothing follows this paragraph to join to it.') };
    if (below.tagName === 'TABLE') {
      return { refusal: t('A table stands between these lines — a paragraph cannot be joined across it.') };
    }
    if (below.dataset.new !== undefined) {
      const lower = this.#steps[Number(below.dataset.new)];
      return lower ? this.#continueInto(seam, line, lower, lower.text) : null;
    }
    /* The text being typed is part of the question "does this line show
       anything" — typed away, the line is as empty as one that never had any. */
    const edits = new Map(this.#edits);
    if (typing.kind === 'run') edits.set(typing.run, typed);
    return this.#joinParagraphs(seam, line, below, edits, { element: () => this.#elementOf(typing), at: 'end' });
  }

  /**
   * Parts `k` and `k + 1` of a divided piece of text made one again: the
   * division between two lines taken back.
   */
  #mergeParts(run: number, k: number, side: 'start' | 'end'): Joining | null {
    const count = this.#cuts.get(run)?.length ?? 0;
    if (k < 0 || k + 1 >= count) return null;
    const caret = (at: number | 'start' | 'end'): Caret => ({
      element: () => this.#elementOf(this.#cuts.has(run) ? { kind: 'part', run, part: k } : { kind: 'run', run }),
      at,
    });
    return {
      apply: () => {
        const parts = this.#cuts.get(run);
        /* The typing that just left may have taken a part away already — an
           emptied part alone on its line goes by itself, and those two lines
           are joined by that. The caret goes where they meet. */
        if (!parts || parts.length < count) return { caret: caret(side === 'start' ? 'end' : 'start'), status: null };

        this.#undoStack.push(this.#capture());
        this.#redoStack = [];
        const at = parts[k]!.length;
        const next = [...parts];
        next.splice(k, 2, parts[k]! + parts[k + 1]!);
        if (next.length < 2) {
          this.#cuts.delete(run);
          const whole = next[0]!;
          if (whole === this.preview.source?.textOf(run)) this.#edits.delete(run);
          else this.#edits.set(run, whole);
        } else {
          this.#cuts.set(run, next);
        }
        return { caret: caret(at), status: t('Paragraphs joined — Ctrl+Z splits them again.') };
      },
    };
  }

  /** Two lines added here made one: the lower one's text onto the end of the upper one. */
  #mergeSteps(upper: NewParagraph, lower: NewParagraph): Joining {
    return {
      apply: () => {
        if (!this.#steps.includes(upper) || !this.#steps.includes(lower)) return { caret: null, status: null };
        this.#undoStack.push(this.#capture());
        this.#redoStack = [];
        const at = upper.text.length;
        upper.text += lower.text;
        this.#steps.splice(this.#steps.indexOf(lower), 1);
        return {
          caret: { element: () => this.#elementOf({ kind: 'step', step: upper }), at },
          status: t('Paragraphs joined — Ctrl+Z splits them again.'),
        };
      },
    };
  }

  /**
   * A line added here joined onto the end of the file's line above it: its
   * text goes onto the piece it took its formatting from, and it is no longer
   * a paragraph of its own. Only onto that piece, and only when nothing stands
   * after it — text typed after a link, a picture or a field belongs to none
   * of them, and continuing any of them would change how it looks.
   */
  #continueInto(seam: ParagraphSeam, upper: HTMLElement, step: NewParagraph, text: string): Joining {
    const last = this.#tailOf(Number(upper.dataset.paragraph ?? upper.dataset.pieceOf));
    const pieces = upper.querySelectorAll<HTMLElement>('.ul-office-run[data-run], .ul-office-run[data-part-of]');
    const piece = pieces[pieces.length - 1];
    if (text.length === 0) return { apply: () => ({ caret: this.#endOf(upper), status: null }) };

    const run = piece ? Number(piece.dataset.run ?? piece.dataset.partOf) : NaN;
    if (!piece || holdsBesides(upper, piece, 'after') || step.after !== last || seam.continuedRunAt(last) !== run) {
      return {
        refusal: t('The line this would join ends in something that cannot be continued — a link, a picture or a field.'),
      };
    }

    return {
      apply: () => {
        if (!this.#steps.includes(step)) return { caret: null, status: null };
        this.#undoStack.push(this.#capture());
        this.#redoStack = [];
        let at: number;
        let resume: Typing;
        const parts = this.#cuts.get(run);
        if (parts) {
          const index = parts.length - 1;
          at = parts[index]!.length;
          this.#cuts.set(run, [...parts.slice(0, index), parts[index]! + step.text]);
          resume = index === 0 ? { kind: 'run', run } : { kind: 'part', run, part: index };
        } else {
          const whole = this.#edits.get(run) ?? this.preview.source?.textOf(run) ?? '';
          at = whole.length;
          this.#edits.set(run, whole + step.text);
          resume = { kind: 'run', run };
        }
        this.#steps.splice(this.#steps.indexOf(step), 1);
        return {
          caret: { element: () => this.#elementOf(resume), at },
          status: t('Paragraphs joined — Ctrl+Z splits them again.'),
        };
      },
    };
  }

  /**
   * The paragraph of the file whose end is `upper`'s end, joined with the one
   * whose first line is `lower` — or, where that paragraph shows nothing,
   * removed, which is what Word does there.
   */
  #joinParagraphs(
    seam: ParagraphSeam,
    upper: HTMLElement,
    lower: HTMLElement,
    edits: ReadonlyMap<number, string>,
    caret: Caret,
  ): Joining {
    const head = Number(upper.dataset.paragraph ?? upper.dataset.pieceOf);
    const last = this.#tailOf(head);
    const next = Number(lower.dataset.paragraph);
    const plain = upper.dataset.paragraph === String(last) && this.#lineEnd(last) === upper;

    if (plain && seam.emptyAt(last, edits)) {
      const refusal = this.#removed.has(last) ? t('This paragraph is already removed.') : seam.removalRefusalAt(last, this.#removed);
      if (refusal) return { refusal };
      return {
        apply: () => {
          this.#undoStack.push(this.#capture());
          this.#redoStack = [];
          for (const el of upper.querySelectorAll<HTMLElement>('.ul-office-run[data-run]')) {
            this.#edits.delete(Number(el.dataset.run));
          }
          this.#removed.add(last);
          return {
            caret: caret.at === 'start' ? caret : { element: () => this.#firstRunOf(next), at: 'start' },
            status: t('The empty line was removed — Ctrl+Z brings it back.'),
          };
        },
      };
    }

    /* A line that shows nothing and is not one paragraph's own: joining onto
       it would ask Word's question of a paragraph the line is only part of. */
    if (!plain && blank(upper)) {
      return { refusal: t('That empty line was made by joining or splitting lines — Ctrl+Z undoes that first.') };
    }
    const refusal = seam.joinRefusalAt(last, this.#removed);
    if (refusal) return { refusal };
    if (this.#partner(last) !== next) {
      return {
        refusal: t('Something stands between these paragraphs that this view does not show — a table or a content control.'),
      };
    }
    /* The lines Enter made after `next` keep the properties they were made
       with in Word; here they take the properties of the line they belong
       to, and the join changes which line that is. Where the two are the
       same bytes nobody can tell — otherwise it is refused. */
    if (this.#madeByEnter(next) && !seam.alike(head, next)) {
      return {
        refusal: t('Joining here would change the formatting of lines Enter made after it — Ctrl+Z those first.'),
      };
    }

    return {
      apply: () => {
        this.#keep(last);
        this.#keep(next);
        this.#undoStack.push(this.#capture());
        this.#redoStack = [];
        this.#joins.add(last);
        return { caret, status: t('Paragraphs joined — Ctrl+Z splits them again.') };
      },
    };
  }

  /** The line drawn beside this one — or the table there; `null` at the document's edge. */
  #neighbour(line: HTMLElement, side: 'before' | 'after'): HTMLElement | null {
    const blocks = [
      ...this.preview.body.querySelectorAll<HTMLElement>('[data-paragraph], [data-piece-of], [data-new], table'),
    ].filter(
      (one) => !one.closest('.is-removed, .is-joined') && !(one.tagName === 'TABLE' && one.parentElement?.closest('table')),
    );
    const at = blocks.indexOf(line);
    if (at === -1) return null;
    return blocks[side === 'before' ? at - 1 : at + 1] ?? null;
  }

  /** Where the caret goes at the end of a line: its last piece of text. */
  #endOf(line: HTMLElement | null): Caret | null {
    const pieces = line?.querySelectorAll<HTMLElement>('.ul-office-run') ?? [];
    const piece = pieces[pieces.length - 1];
    const who = piece ? this.#typingOf(piece) : null;
    return who ? { element: () => this.#elementOf(who), at: 'end' } : null;
  }

  /** Where the caret goes at the start of a line: its first piece of text. */
  #startOf(line: HTMLElement | null): Caret | null {
    const piece = line?.querySelector<HTMLElement>('.ul-office-run') ?? null;
    const who = piece ? this.#typingOf(piece) : null;
    return who ? { element: () => this.#elementOf(who), at: 'start' } : null;
  }

  /** The first piece of text of a paragraph of the file, wherever it is drawn now. */
  #firstRunOf(paragraph: number): HTMLElement | null {
    for (const [run, home] of [...this.#home].sort((a, b) => a[0] - b[0])) {
      if (home !== paragraph) continue;
      const element = this.preview.body.querySelector<HTMLElement>(`.ul-office-run[data-run="${run}"]`);
      if (element) return element;
    }
    return null;
  }

  /** The element a piece of text is drawn in now — found again after a redraw. */
  #elementOf(typing: Typing): HTMLElement | null {
    const body = this.preview.body;
    if (typing.kind === 'cell') {
      const position = this.#rows.indexOf(typing.row);
      return position === -1
        ? null
        : body.querySelector<HTMLElement>(`[data-new-row="${position}"] [data-cell="${typing.cell}"] .ul-office-run`);
    }
    if (typing.kind === 'step') {
      const position = this.#steps.indexOf(typing.step);
      return position === -1 ? null : body.querySelector<HTMLElement>(`[data-new="${position}"] .ul-office-run`);
    }
    if (typing.kind === 'part' && typing.part > 0) {
      return body.querySelector<HTMLElement>(`[data-part-of="${typing.run}"][data-part="${typing.part}"]`);
    }
    return body.querySelector<HTMLElement>(`.ul-office-run[data-run="${typing.run}"]`);
  }

  /**
   * Whether Enter made lines after this paragraph's first — divisions of it
   * or of anything joined onto it, or paragraphs added after the last of
   * them: the lines whose properties a join in front of them would change.
   */
  #madeByEnter(paragraph: number): boolean {
    const members = [paragraph];
    for (let at = paragraph, next = this.#partner(at); this.#joins.has(at) && next !== null; at = next, next = this.#partner(at)) {
      members.push(next);
    }
    const tail = members[members.length - 1]!;
    return (
      [...this.#cuts.keys()].some((run) => members.includes(this.#home.get(run) ?? -1)) ||
      this.#steps.some((step) => step.after === tail && step.text.length > 0)
    );
  }

  /** Keeps a paragraph as it was drawn, for every redraw to start from — taken once, while it still is. */
  #keep(index: number): void {
    if (this.#pristine.has(index)) return;
    const element = this.preview.body.querySelector<HTMLElement>(`[data-paragraph="${index}"]`);
    if (element) this.#pristine.set(index, element.cloneNode(true) as HTMLElement);
  }

  /** The next paragraph of the body the plan keeps after this one — the one a join joins it with. */
  #partner(index: number): number | null {
    for (let i = this.#order.indexOf(index) + 1; i > 0 && i < this.#order.length; i++) {
      if (!this.#removed.has(this.#order[i]!)) return this.#order[i]!;
    }
    return null;
  }

  /** The paragraph whose line this one's content is drawn in — itself, or the first of the joins it was pulled into. */
  #headOf(index: number): number {
    let at = index;
    while (this.#joinedInto.has(at)) at = this.#joinedInto.get(at)!;
    return at;
  }

  /** The last paragraph joined into the line a paragraph heads — the one whose end is that line's end. */
  #tailOf(head: number): number {
    let at = head;
    for (let next = this.#partner(at); next !== null && this.#joinedInto.get(next) === at; next = this.#partner(at)) at = next;
    return at;
  }

  /* ── a paragraph that is not in the file yet ─────────────────────── */

  /**
   * Adds a paragraph after the one the cursor is in — or, in a table, a row
   * below the row it is in, which is the same thing one unit up.
   *
   * A cell used to be the refusal here: the grid around it declares row and
   * column counts, and adding a paragraph to one says nothing about them. A
   * row says everything about them, so it is the change a table can take —
   * and the refusals that are left are still spoken out loud rather than
   * swallowed, because a command that appears to do nothing teaches people the
   * program is unreliable.
   */
  insertParagraph(): void {
    const source = this.preview.source;
    if (!source?.paragraphs && !source?.rows) return;

    /* Read where the cursor is BEFORE anything moves, because the two lines
       after this move a great deal. */
    const at = this.#insertionPoint();

    /*
     * Then finish whatever is being typed, and finish it now.
     *
     * The redraw below replaces every node of the plan, and a node taken out
     * from under a caret blurs into a handler whose element is already gone —
     * and, if the text was left empty, into a handler that removes a step and
     * renumbers the ones after it. Letting that happen first, and then asking
     * again where the step it anchored to has ended up, is the difference
     * between a paragraph landing where the person was looking and landing
     * somewhere else entirely.
     */
    const typing = document.activeElement;
    if (typing instanceof HTMLElement && typing.isContentEditable) typing.blur();

    if ('refusal' in at) {
      this.#statusEmitter.fire(at.refusal);
      return;
    }

    /*
     * In a table the same key means the same thing one unit up: a row below
     * the row the cursor is in, with a cell for every cell that row has. It
     * is drawn where the save will put it — below the last row a merged cell
     * reaches, which is where Word puts it.
     */
    if ('row' in at) {
      const position = this.#positionForRow(at);
      const row: NewTableRow = { after: at.row, cells: at.shape.map(() => '') };
      this.#rows.splice(position, 0, row);
      this.#syncSteps();
      this.#emitDirty();

      const fresh = this.preview.body.querySelector<HTMLElement>(
        `[data-new-row="${position}"] [data-cell="0"] .ul-office-run`,
      );
      if (fresh) {
        this.#flow?.scrollTo(fresh);
        this.#openForTyping(fresh, { kind: 'cell', row, cell: 0 });
      }
      this.#statusEmitter.fire(t('Row added — type into its cells; Ctrl+Z takes it back.'));
      return;
    }

    /*
     * No undo entry yet, deliberately. An empty paragraph is not a change to the
     * file, and one that is abandoned without a word typed into it disappears on
     * its own — an undo step that restores the same state is a keystroke that
     * appears not to work. The history is written when there is something in it.
     */
    const position = this.#positionFor(at);
    const step: NewParagraph = { after: at.after, text: '' };
    this.#steps.splice(position, 0, step);
    this.#syncSteps();
    this.#emitDirty();

    const fresh = this.preview.body.querySelector<HTMLElement>(
      `[data-new="${position}"] .ul-office-run`,
    );
    if (fresh) {
      this.#flow?.scrollTo(fresh);
      this.#openForTyping(fresh, { kind: 'step', step });
    }
  }

  /** Where a new paragraph — or, in a table, a new row — would go, or why it would not. */
  #insertionPoint():
    | { after: number; behind: NewParagraph | null }
    | { row: number; shape: number[]; behind: NewTableRow | null }
    | { refusal: string } {
    const body = this.preview.body;
    const anchor = document.getSelection()?.anchorNode ?? null;
    const inside = anchor && body.contains(anchor) ? anchor : null;
    const element = inside instanceof Element ? inside : (inside?.parentElement ?? null);

    /* Inside a row that is itself only a plan: the new one follows the same
       row of the file, and sits immediately behind this one. */
    const inRow = element?.closest<HTMLElement>('[data-new-row]');
    if (inRow) {
      const seam = this.preview.source?.rows;
      const planned = this.#rows[Number(inRow.dataset.newRow)];
      if (seam && planned) {
        return { row: planned.after, shape: seam.shapeAt(planned.after), behind: planned };
      }
    }

    /* Inside a paragraph that is itself only a plan: the new one follows the
       same paragraph of the file, and sits immediately behind this one. */
    const added = element?.closest<HTMLElement>('[data-new]');
    if (added) {
      const step = this.#steps[Number(added.dataset.new)];
      if (step) return { after: step.after, behind: step };
    }

    const paragraph = element?.closest<HTMLElement>('[data-paragraph], [data-piece-of]');
    if (paragraph) {
      const index = Number(paragraph.dataset.paragraph ?? paragraph.dataset.pieceOf);
      /* A paragraph Enter split takes a new one only after its last line: a
         step names a paragraph of the file, and the plan has no place between
         two lines of one. */
      if (this.#lineEnd(index) !== paragraph) {
        return {
          refusal: t('A new paragraph can follow only the last line of a split paragraph — Ctrl+Z joins the split back.'),
        };
      }
      /* And a line paragraphs were joined into ends where the last of them
         ends — the one a new paragraph follows. */
      return { after: this.#tailOf(index), behind: null };
    }

    /* In a cell, the unit is the row. The cursor is in a paragraph of a table
       and there is no place in the body for a new one — but there is a place
       in the table for a new row, which is what the same key has always meant
       one unit up. A cell the seam has no row for, or a table it will not add
       to, answers with the reason. */
    const cell = element?.closest<HTMLElement>('td, th');
    if (cell) {
      const seam = this.preview.source?.rows;
      const marked = cell.closest<HTMLElement>('tr')?.dataset.row;
      if (!seam || marked === undefined) {
        return {
          refusal: t('A new paragraph can only go into the body of the document — not into a table cell or a text box.'),
        };
      }
      const index = Number(marked);
      const refusal = seam.refusalAt(index);
      return refusal ? { refusal } : { row: index, shape: seam.shapeAt(index), behind: null };
    }

    const run = element?.closest<HTMLElement>('.ul-office-run[data-run]');
    const refusal = run ? this.preview.source?.paragraphs?.refusalNear(Number(run.dataset.run)) : null;
    return { refusal: refusal ?? t('Put the cursor in a paragraph of the document first.') };
  }

  /**
   * The place in the list that puts the new paragraph where the eye expects it.
   *
   * Steps sharing a source paragraph are drawn in list order, so a paragraph
   * added from the source itself belongs **before** the ones already following
   * it, and one added from inside a step belongs directly behind that step. The
   * step is looked up by identity rather than by the position it had a moment
   * ago, because finishing the typing above may have removed it.
   */
  #positionFor(at: { after: number; behind: NewParagraph | null }): number {
    if (at.behind) {
      const found = this.#steps.indexOf(at.behind);
      if (found !== -1) return found + 1;
    }
    const first = this.#steps.findIndex((step) => step.after === at.after);
    return first === -1 ? this.#steps.length : first;
  }

  /** And the same place in the list of rows, by the same rule. */
  #positionForRow(at: { row: number; behind: NewTableRow | null }): number {
    if (at.behind) {
      const found = this.#rows.indexOf(at.behind);
      if (found !== -1) return found + 1;
    }
    const first = this.#rows.findIndex((row) => row.after === at.row);
    return first === -1 ? this.#rows.length : first;
  }

  /* ── a paragraph the file will no longer have ────────────────────── */

  /**
   * Removes the paragraph the cursor is in.
   *
   * A paragraph of the plan simply leaves the plan. A paragraph of the file
   * joins `#removed`: nothing happens to the file until a save, the element
   * stays in the view — hidden — and Ctrl+Z is a change of mind rather than a
   * repair. The refusals are the seam's, and they are sentences: a section
   * marker, half a field, the last paragraph standing each say why, because a
   * command that appears to do nothing teaches people the program is
   * unreliable.
   */
  removeParagraph(): void {
    const seam = this.preview.source?.paragraphs;
    /* A document whose every paragraph is inside a table has no paragraph
       seam and still has rows: a row the plan added can be taken back there
       too, and that is the only thing this command can do in it. */
    if (!seam && !this.preview.source?.rows) return;

    /* Read where the cursor is BEFORE the blur below moves everything. */
    const at = this.#removalPoint(seam);

    /* Then finish whatever is being typed, and finish it now — the same
       discipline `insertParagraph` spells out. What that blur may do to the
       plan is answered below by looking the step up again. */
    const typing = document.activeElement;
    if (typing instanceof HTMLElement && typing.isContentEditable) typing.blur();

    if ('refusal' in at) {
      this.#statusEmitter.fire(at.refusal);
      return;
    }

    if ('tableRow' in at) {
      /* The blur above may have taken the row itself — one nobody typed into
         goes the moment its caret leaves — so it is looked up only now. */
      const position = this.#rows.indexOf(at.tableRow);
      if (position === -1) {
        this.#afterRemoval(null);
        return;
      }
      const worth = at.tableRow.cells.some((cell) => cell.length > 0);
      if (worth) {
        this.#undoStack.push(this.#capture());
        this.#redoStack = [];
      }
      this.#rows.splice(position, 1);
      this.#syncSteps();
      this.#emitDirty();
      this.#afterRemoval(null);
      // After `#emitDirty`, which writes the ordinary status line over anything before it.
      if (worth) this.#statusEmitter.fire(t('Row removed — Ctrl+Z brings it back.'));
      return;
    }

    if ('step' in at) {
      /*
       * The blur above may have taken the step itself — an empty one goes the
       * moment its caret leaves — so its position is read only now. Splicing
       * at a remembered position, or at `indexOf === -1`, would take some
       * other person's paragraph: `splice(-1, 1)` removes the LAST element,
       * which is a different paragraph anywhere in the document.
       */
      const position = this.#steps.indexOf(at.step);
      if (position === -1) {
        this.#afterRemoval(null);
        return;
      }
      /* Whether there is anything to undo back to is read now, after the blur
         has written down what was typed — before it, a paragraph somebody had
         typed "hello" into still reads as empty, and its removal would leave
         an undo that restores nothing. */
      const worth = at.step.text.length > 0;
      if (worth) {
        this.#undoStack.push(this.#capture());
        this.#redoStack = [];
      }
      const landing = this.#landingAfter(at.element);
      this.#steps.splice(position, 1);
      this.#syncSteps();
      this.#emitDirty();
      this.#afterRemoval(landing);
      // After `#emitDirty`, which writes the ordinary status line over anything before it.
      if (worth) this.#statusEmitter.fire(t('Paragraph removed — Ctrl+Z brings it back.'));
      return;
    }

    this.#undoStack.push(this.#capture());
    this.#redoStack = [];
    /* The rewrites inside it go with it — they sit inside the very range the
       save will cut, and two operations over the same bytes is how offsets
       move under each other. The snapshot above still holds them, so an undo
       brings the paragraph back with the retyping intact. */
    for (const el of at.element.querySelectorAll<HTMLElement>('.ul-office-run[data-run]')) {
      this.#edits.delete(Number(el.dataset.run));
    }
    const landing = this.#landingAfter(at.element);
    this.#removed.add(at.paragraph);
    this.#syncSteps();
    this.#emitDirty();
    this.#afterRemoval(landing);
    this.#statusEmitter.fire(t('Paragraph removed — Ctrl+Z brings it back.'));
  }

  /** The paragraph the cursor is in: a step of the plan, an ordinal of the file, or a refusal. */
  #removalPoint(
    seam: ParagraphSeam | undefined,
  ):
    | { step: NewParagraph; element: HTMLElement }
    | { tableRow: NewTableRow; element: HTMLElement }
    | { paragraph: number; element: HTMLElement }
    | { refusal: string } {
    const body = this.preview.body;
    const anchor = document.getSelection()?.anchorNode ?? null;
    const inside = anchor && body.contains(anchor) ? anchor : null;
    const element = inside instanceof Element ? inside : (inside?.parentElement ?? null);

    /* A row only the plan has simply leaves the plan. A row the file already
       has is a different question, and the sentence below answers it. */
    const inRow = element?.closest<HTMLElement>('[data-new-row]');
    if (inRow) {
      const row = this.#rows[Number(inRow.dataset.newRow)];
      if (row) return { tableRow: row, element: inRow };
    }

    const added = element?.closest<HTMLElement>('[data-new]');
    if (added) {
      const step = this.#steps[Number(added.dataset.new)];
      if (step) return { step, element: added };
    }

    /* A blank spacer line carries the ordinal too, and the selection lands in
       it when clicked — measured, not assumed, because a third of the real
       corpus's body paragraphs are blank and they are exactly what people
       want gone. */
    const paragraph = seam ? element?.closest<HTMLElement>('[data-paragraph], [data-piece-of]') : null;
    if (paragraph) {
      const index = Number(paragraph.dataset.paragraph ?? paragraph.dataset.pieceOf);
      /* Removing one line of a split paragraph would cut through the range the
         split already rewrites; the split is taken back first. */
      if (this.#lineEnd(index) !== this.preview.body.querySelector(`[data-paragraph="${index}"]`)) {
        return { refusal: t('This paragraph was split with Enter — Ctrl+Z joins it back before it can be removed.') };
      }
      /* And a line joined from several would leave the join nothing to join. */
      if (this.#joins.has(index)) {
        return { refusal: t('This line was joined from several paragraphs — Ctrl+Z splits them apart before it can be removed.') };
      }
      if (this.#removed.has(index)) return { refusal: t('This paragraph is already removed.') };
      /* `seam` is what marked this paragraph in the first place — the guard
         above only narrows the type. */
      const refusal = seam!.removalRefusalAt(index, this.#removed);
      return refusal ? { refusal } : { paragraph: index, element: paragraph };
    }

    if (element?.closest('td, th')) {
      return {
        refusal: t(
          'Only a paragraph in the body of the document can be removed — not one in a table cell or a text box.',
        ),
      };
    }

    return { refusal: t('Put the cursor in a paragraph of the document first.') };
  }

  /**
   * Where the cursor should stand once this element is hidden or gone.
   *
   * The next visible paragraph of the file, or the previous one from the end —
   * read BEFORE the plan is redrawn, because the redraw replaces every planned
   * node. Without this the selection stays anchored inside the hidden element,
   * and the next press of the same key would be aimed at a paragraph that is
   * already gone.
   */
  #landingAfter(element: HTMLElement): HTMLElement | null {
    const marked = [
      ...this.preview.body.querySelectorAll<HTMLElement>('[data-paragraph]'),
    ].filter((one) => one !== element && !this.#removed.has(Number(one.dataset.paragraph)));
    for (const candidate of marked) {
      if (element.compareDocumentPosition(candidate) & Node.DOCUMENT_POSITION_FOLLOWING) {
        return candidate;
      }
    }
    return marked[marked.length - 1] ?? null;
  }

  #afterRemoval(landing: HTMLElement | null): void {
    const selection = document.getSelection();
    if (!selection) return;
    if (landing?.isConnected) selection.collapse(landing, 0);
    else selection.removeAllRanges();
    this.#root?.focus();
  }

  /**
   * What was typed into a paragraph of the plan.
   *
   * The step is passed by identity rather than by the position it held when the
   * typing began, because between those two moments an undo may have rebuilt the
   * list; a step that is no longer in it is one this typing has nothing to say
   * about.
   *
   * Left empty, it goes. An empty new paragraph is one nobody typed into: it is
   * never written, so leaving it on the page would be showing a line the file
   * will not have — and it would be a line with no run in it, which is a line
   * nobody could ever click into again.
   */
  #recordStep(step: NewParagraph, text: string): void {
    const position = this.#steps.indexOf(step);
    if (position === -1) return;

    if (text.length === 0) {
      /* Nothing was ever typed into it, so there is nothing to undo back to —
         it leaves as quietly as it arrived. */
      if (step.text.length === 0) {
        this.#steps.splice(position, 1);
        this.#syncSteps();
        this.#emitDirty();
        return;
      }
    } else if (step.text === text) {
      return;
    }

    this.#undoStack.push(this.#capture());
    this.#redoStack = [];
    if (text.length === 0) this.#steps.splice(position, 1);
    else step.text = text;

    this.#syncSteps();
    this.#emitDirty();
  }

  /**
   * What was typed into one cell of a row the plan added.
   *
   * The row is passed by identity rather than by the position it held when
   * the typing began, for the reason a step is: an undo between those two
   * moments may have rebuilt the list.
   *
   * A row nobody typed into anywhere goes, the rule a new paragraph keeps —
   * and for a stronger reason here. An added row written with every cell
   * empty would be a row of cells with no text in any of them, and a cell
   * with no text has nothing to double-click: the person would be left a row
   * they could never type into again.
   */
  #recordCell(row: NewTableRow, cell: number, text: string): void {
    const position = this.#rows.indexOf(row);
    if (position === -1 || row.cells[cell] === undefined) return;

    if (row.cells[cell] === text) {
      if (text.length > 0 || row.cells.some((one) => one.length > 0)) return;
      /* Nothing was ever typed into it, so there is nothing to undo back to —
         it leaves as quietly as it arrived. */
      this.#rows.splice(position, 1);
      this.#syncSteps();
      this.#emitDirty();
      return;
    }

    this.#undoStack.push(this.#capture());
    this.#redoStack = [];
    row.cells[cell] = text;
    if (row.cells.every((one) => one.length === 0)) this.#rows.splice(position, 1);
    this.#syncSteps();
    this.#emitDirty();
  }

  /**
   * Draws the plan onto the page.
   *
   * Rebuilt whole rather than patched, because an undo can change the list in
   * any way at all and a redraw of a handful of nodes is cheaper than being
   * wrong about which ones moved. The tag is taken from what the new paragraph
   * follows, so a paragraph added inside a numbered list is a list item and the
   * browser renumbers the list exactly as the reopened file will.
   */
  #syncSteps(): void {
    const body = this.preview.body;
    /* The joins and the splits first: a step following a paragraph is drawn
       after the last line its content went into, so the lines have to be
       there to be followed. */
    this.#syncLines();
    this.#syncMerges();
    this.#syncRows();
    for (const stale of [...body.querySelectorAll('[data-new]')]) stale.remove();

    /* The paragraphs the plan takes away are hidden rather than dropped: the
       element goes on anchoring any new paragraphs drawn after it, and a
       hidden list item is skipped by the browser's numbering exactly as the
       reopened file will skip the paragraph. */
    for (const el of body.querySelectorAll<HTMLElement>('[data-paragraph]')) {
      el.classList.toggle('is-removed', this.#removed.has(Number(el.dataset.paragraph)));
    }

    const last = new Map<number, HTMLElement>();
    this.#steps.forEach((step, position) => {
      const anchor = last.get(step.after) ?? this.#lineEnd(step.after);
      if (!anchor) return;

      const element = document.createElement(anchor.tagName === 'LI' ? 'li' : 'p');
      element.dataset.new = String(position);
      if (anchor.style.textAlign) element.style.textAlign = anchor.style.textAlign;

      const piece = document.createElement('span');
      piece.className = 'ul-office-run is-new';
      piece.textContent = step.text;
      element.appendChild(piece);

      anchor.after(element);
      last.set(step.after, element);
    });

    /* One `numId` is ONE counter in Word, however many visual groups the list
       is drawn in — removing the first item renumbers a group pages away. So
       every group's `start` is recomputed from what is visible above it,
       planned additions counted and planned removals not. */
    const counters = new Map<string, number>();
    for (const group of body.querySelectorAll<HTMLElement>('[data-num]')) {
      const key = group.dataset.num ?? '';
      const sofar = counters.get(key) ?? 0;
      if (group.tagName === 'OL') {
        if (sofar > 0) group.setAttribute('start', String(sofar + 1));
        else group.removeAttribute('start');
      }
      /* A list item joined onto the line above is no longer an item: its
         numbering went with its properties. */
      let visible = 0;
      for (const item of group.children) {
        if (item instanceof HTMLElement && !item.classList.contains('is-removed') && !item.classList.contains('is-joined')) {
          visible++;
        }
      }
      counters.set(key, sofar + visible);
    }

    /* The flow measures the document once and keeps the number; a document that
       grew and did not say so has a last page nobody can reach — and one that
       shrank, a last page past its own end. */
    this.#flow?.relayout();
  }

  /**
   * Draws the rows the plan adds onto the page.
   *
   * The discipline the steps keep, once more: every planned row is removed
   * and drawn again, because an undo can change the list in any way at all.
   * A row goes **after the row the save will put it after** — below the last
   * row a merged cell reaches, which the seam answers and Word agrees with —
   * and carries a cell for every cell of that row, as wide across the grid as
   * that row's cells are. What a person sees is the row the file will hold.
   */
  /**
   * Draws the merges onto the page: the cells the plan takes become one.
   *
   * Put back whole and then applied whole, the way `#syncRows` rebuilds rather
   * than patches — done in place because these are the **file's** own cells
   * rather than elements the plan made, so there is nothing to throw away and
   * redraw. A swallowed cell keeps its element and is hidden; its content
   * moves into the first cell inside a marker that says which cell it came
   * from, which is what lets the next redraw put it back.
   *
   * The runs keep their `data-run`, so a piece of text inside a merged cell is
   * still double-clickable and still retyped by ordinal — and `applyDocxEdits`
   * carries exactly those rewrites into the markup the merge writes.
   *
   * A cell showing nothing brings nothing, which is Word's own rule for a
   * merge: an empty cell merged with one holding a sentence gives one
   * paragraph rather than a blank line above it.
   */
  #syncMerges(): void {
    const body = this.preview.body;

    for (const carried of [...body.querySelectorAll<HTMLElement>('[data-merged-from]')]) {
      const home = carried
        .closest<HTMLElement>('tr')
        ?.querySelector<HTMLElement>(`:scope > [data-tc="${carried.dataset.mergedFrom}"]`);
      if (home) home.append(...carried.childNodes);
      carried.remove();
    }
    for (const cell of body.querySelectorAll<HTMLTableCellElement>('td[data-tc], th[data-tc]')) {
      cell.hidden = false;
      cell.colSpan = Number(cell.dataset.span ?? 1);
      delete cell.dataset.merged;
    }

    for (const plan of this.#merges) {
      const row = body.querySelector<HTMLElement>(`tr[data-row="${plan.row}"]`);
      const own = (at: number) => row?.querySelector<HTMLTableCellElement>(`:scope > [data-tc="${at}"]`) ?? null;
      const first = own(plan.from);
      if (!row || !first) continue;

      let span = Number(first.dataset.span ?? 1);
      for (let at = plan.from + 1; at < plan.from + plan.count; at++) {
        const cell = own(at);
        if (!cell) continue;
        span += Number(cell.dataset.span ?? 1);
        if ((cell.textContent ?? '').trim().length > 0) {
          const carried = document.createElement('div');
          carried.dataset.mergedFrom = String(at);
          carried.append(...cell.childNodes);
          first.appendChild(carried);
        }
        cell.hidden = true;
      }
      first.colSpan = span;
      first.dataset.merged = 'true';
    }
  }

  #syncRows(): void {
    const body = this.preview.body;
    const seam = this.preview.source?.rows;
    for (const stale of [...body.querySelectorAll('[data-new-row]')]) stale.remove();
    if (!seam) return;

    /** The last row drawn after each source row, so several keep their order. */
    const last = new Map<number, HTMLElement>();
    this.#rows.forEach((plan, position) => {
      const anchor = last.get(plan.after) ?? body.querySelector<HTMLElement>(`tr[data-row="${seam.anchorAt(plan.after)}"]`);
      if (!anchor) return;

      const shape = seam.shapeAt(plan.after);
      const row = document.createElement('tr');
      row.dataset.newRow = String(position);

      plan.cells.forEach((text, k) => {
        /* A row added under a heading row is a heading row too — Word copies
           the `w:tblHeader` — so the cell is drawn as the one above it is. */
        const above = anchor.children[k];
        const cell = document.createElement(above?.tagName === 'TH' ? 'th' : 'td');
        cell.dataset.cell = String(k);
        const span = shape[k] ?? 1;
        if (span > 1) cell.colSpan = span;

        const line = document.createElement('p');
        const piece = document.createElement('span');
        piece.className = 'ul-office-run is-new';
        piece.textContent = text;
        line.appendChild(piece);
        cell.appendChild(line);
        row.appendChild(cell);
      });

      anchor.after(row);
      last.set(plan.after, row);
    });
  }

  /**
   * Draws the joins and the splits onto the page.
   *
   * The discipline the steps keep: rebuilt whole, because an undo can change
   * them in any way at all — from the copy of each paragraph taken before it
   * was first joined or split, with the text the plan holds now. A
   * paragraph's own element stays, since everything else is anchored to it;
   * its content is put back, and then moved and cut again.
   *
   * The joins go first, last one first: the next paragraph's content goes
   * into the element of the one it is joined onto — so the joined line keeps
   * that element's kind, a heading or a list item, as the paragraph keeps its
   * properties — and its own element is hidden, emptied. Last one first, so a
   * chain gathers from its far end into its head.
   *
   * The splits go after, so a split of a joined line is cut out of the line
   * as it is drawn: each line after the first is a new element of the kind of
   * the line it was cut from — a split heading is two headings, a split list
   * item two items the browser numbers as the reopened file will. The range
   * that cuts it takes the run's formatting along, wrapper by wrapper.
   */
  #syncLines(): void {
    const body = this.preview.body;
    const source = this.preview.source;
    for (const stale of [...body.querySelectorAll('[data-piece-of]')]) stale.remove();
    for (const hidden of [...body.querySelectorAll('.is-joined')]) hidden.classList.remove('is-joined');

    for (const [index, pristine] of this.#pristine) {
      const paragraph = body.querySelector<HTMLElement>(`[data-paragraph="${index}"]`);
      if (!paragraph) continue;
      paragraph.replaceChildren(...(pristine.cloneNode(true) as HTMLElement).childNodes);
      for (const run of paragraph.querySelectorAll<HTMLElement>('.ul-office-run[data-run]')) {
        const ordinal = Number(run.dataset.run);
        setRunText(run, this.#edits.get(ordinal) ?? source?.textOf(ordinal) ?? '');
      }
    }

    this.#joinedInto = new Map();
    for (const first of [...this.#joins].sort((a, b) => b - a)) {
      const second = this.#partner(first);
      const into = body.querySelector<HTMLElement>(`[data-paragraph="${first}"]`);
      const from = second === null ? null : body.querySelector<HTMLElement>(`[data-paragraph="${second}"]`);
      if (second === null || !into || !from) continue;
      into.append(...from.childNodes);
      from.classList.add('is-joined');
      this.#joinedInto.set(second, first);
    }

    /* In document order — which is ordinal order — so a later split in the
       same paragraph is looked for in the line an earlier one left it in. */
    for (const [run, parts] of [...this.#cuts].sort((a, b) => a[0] - b[0])) {
      let span = body.querySelector<HTMLElement>(`.ul-office-run[data-run="${run}"]`);
      let holder = span?.closest<HTMLElement>('[data-paragraph], [data-piece-of]');
      if (!span || !holder) continue;
      const index = holder.dataset.paragraph ?? holder.dataset.pieceOf ?? '';
      setRunText(span, parts.join(''));

      for (let part = 1; part < parts.length; part++) {
        const text = textsIn(span)[0];
        if (!text) break;
        const cut = document.createRange();
        cut.setStart(text, parts[part - 1]!.length);
        cut.setEnd(holder, holder.childNodes.length);
        const moved = cut.extractContents();

        const line = holder.cloneNode(false) as HTMLElement;
        line.removeAttribute('id');
        delete line.dataset.paragraph;
        line.dataset.pieceOf = index;
        line.append(moved);
        holder.after(line);

        /* The range copied the run's element on its way out, attributes and
           all — the ordinal on the first cut, the previous part's number on
           every cut after it — and that copy is this part now. Looked for by
           either: by the ordinal alone, a third line kept the second's number
           and what was typed into it went into the wrong part. */
        const copy = line.querySelector<HTMLElement>(
          `.ul-office-run[data-run="${run}"], .ul-office-run[data-part-of="${run}"]`,
        );
        if (!copy) break;
        delete copy.dataset.run;
        copy.dataset.partOf = String(run);
        copy.dataset.part = String(part);
        span = copy;
        holder = line;
      }
    }
  }

  /**
   * The element a paragraph of the file ends in: the last line of the lines
   * its content is drawn in — its own, or those of the paragraph it was
   * joined onto, split or not.
   */
  #lineEnd(index: number): HTMLElement | null {
    const body = this.preview.body;
    const head = this.#headOf(index);
    const lines = body.querySelectorAll<HTMLElement>(`[data-piece-of="${head}"]`);
    return lines[lines.length - 1] ?? body.querySelector<HTMLElement>(`[data-paragraph="${head}"]`);
  }

  #restore(snapshot: Snapshot): void {
    const source = this.preview.source;
    this.#edits = snapshot.edits;
    this.#steps = snapshot.steps;
    this.#removed = new Set(snapshot.removed);
    this.#cuts = new Map(snapshot.cuts.map(([run, parts]) => [run, [...parts]]));
    this.#joins = new Set(snapshot.joins);
    this.#rows = snapshot.rows;
    this.#merges = snapshot.merges;
    if (!source) return;

    /* Only the pieces that stand for something in the file — a piece that is
       only in the plan has no ordinal there, and asking for one would answer
       with the empty string and blank the paragraph. */
    for (const el of this.preview.body.querySelectorAll<HTMLElement>('.ul-office-run[data-run]')) {
      const index = Number(el.dataset.run);
      setRunText(el, snapshot.edits.get(index) ?? source.textOf(index));
    }
    this.#syncSteps();
    this.#emitDirty();
  }

  #emitDirty(): void {
    const dirty = this.#key() !== this.#saved;
    if (dirty !== this.#dirty) {
      this.#dirty = dirty;
      this.#dirtyEmitter.fire(dirty);
    }
    const changes =
      this.#edits.size +
      this.#steps.filter((step) => step.text.length > 0).length +
      this.#removed.size +
      [...this.#cuts.values()].reduce((sum, parts) => sum + parts.length - 1, 0) +
      this.#joins.size +
      this.#written().length;
    this.#statusEmitter.fire(
      dirty
        ? t('{words} words · {n} edits', { words: this.#words, n: changes })
        : this.preview.source
          ? t('{n} words · double-click text to edit', { n: this.#words })
          : t('{n} words · read-only', { n: this.#words }),
    );
  }

  isDirty(): boolean {
    return this.#dirty;
  }

  async save(target?: SaveTarget, options?: WriteOptions): Promise<SaveResult> {
    const source = this.preview.source;
    /* A view with no seam declares no `edit` capability, so the shell never
       offers this — the guard is for the keyboard shortcut, which asks the
       editor directly. */
    if (!source) throw new Error(t('This document is open for reading only.'));

    /* What is being typed is part of what is saved. The shell asks for a save
       without asking the caret to leave first, and text still under the caret
       has not been written down — it used to be, because Enter wrote it down
       and people pressed Enter; now Enter begins a paragraph. */
    const typing = document.activeElement;
    if (typing instanceof HTMLElement && typing.isContentEditable && this.#root?.contains(typing)) typing.blur();

    const uri = target?.uri ?? this.doc.uri;
    const edits = [...this.#edits].map(([index, text]) => ({ index, text }));
    const added = this.#steps.filter((step) => step.text.length > 0);
    const removed = [...this.#removed].sort((a, b) => a - b);
    const divided: DividedPiece[] = [...this.#cuts].map(([index, parts]) => ({ index, parts }));
    const joined = [...this.#joins].sort((a, b) => a - b);
    const rows = this.#written();
    /* The plan these bytes hold, taken before the write: what is typed while
       it is on its way is not in them. */
    const key = this.#key();

    await this.host.fs.writeBytes(
      uri,
      source.write(edits, added, removed, divided, joined, rows, this.#merges),
      options,
    );

    /*
     * Nothing is cleared and nothing is committed. Every save writes the file as
     * it was opened with the whole plan applied to it, so saving twice writes
     * the same bytes — and the history stays, which is the only way changing
     * your mind about a paragraph you added is something a person can do. What
     * is recorded is simply which plan the file on disk now holds.
     */
    this.#saved = key;
    this.#emitDirty();

    /*
     * No fidelity warning, and for a reason: the write changes exactly the
     * ranges the user rewrote, and every other part of the archive passes
     * through untouched. A warning on every save blunts the one that actually
     * means something.
     */
    return { uri, lostFidelity: [] };
  }

  undo(): void {
    const previous = this.#undoStack.pop();
    if (!previous) return;
    this.#redoStack.push(this.#capture());
    this.#restore(previous);
  }

  redo(): void {
    const next = this.#redoStack.pop();
    if (!next) return;
    this.#undoStack.push(this.#capture());
    this.#restore(next);
  }

  canUndo(): boolean {
    return this.#undoStack.length > 0;
  }

  canRedo(): boolean {
    return this.#redoStack.length > 0;
  }

  /**
   * Whether this document can take a new paragraph at all.
   *
   * Not whether the cursor is somewhere one may go — that is answered out loud,
   * with a reason, when the command runs. This is the coarser question the shell
   * needs to decide whether the entry belongs in this document's menu: a Word
   * document says yes, and the OpenDocument text, the old binary `.doc` and the
   * Rich Text driven by this same class all say no, because their seams offer
   * nothing to say it with.
   */
  canInsertParagraph(): boolean {
    return this.preview.source?.paragraphs !== undefined;
  }

  /**
   * The coarse question for merging cells: has this format an answer for
   * merging the cells of a table at all? A Word document says yes; the
   * OpenDocument text, which can add a row but not merge cells, the old
   * binary `.doc` and the Rich Text driven by this same class say no.
   */
  canMergeCells(): boolean {
    return this.preview.source?.rows?.mergeRefusalAt !== undefined;
  }

  /**
   * The cells somebody selected, merged into one — `Ctrl+M`.
   *
   * The first gesture here that reads a **range**. Everything before it asked
   * `getSelection()` for one node and ignored the other end, which is why a
   * drag across two cells has until now added a row to whichever cell it began
   * in and said nothing about the rest.
   */
  mergeCells(): void {
    const source = this.preview.source;
    if (!source?.rows?.mergeRefusalAt) return;

    /* Where the selection is, read BEFORE the blur below — blurring collapses
       it, and a collapsed selection is one cell, which is not a merge. */
    const at = this.#mergePoint();

    const typing = document.activeElement;
    if (typing instanceof HTMLElement && typing.isContentEditable) typing.blur();

    if ('refusal' in at) {
      this.#statusEmitter.fire(at.refusal);
      return;
    }

    /* The snapshot is of the plan BEFORE this merge, because that is what an
       undo comes back to — the order every other gesture here keeps. */
    this.#undoStack.push(this.#capture());
    this.#redoStack = [];
    this.#merges.push({ row: at.row, from: at.from, count: at.count });
    this.#syncSteps();
    this.#emitDirty();
    this.#statusEmitter.fire(t('Cells merged — Ctrl+Z takes it back.'));
  }

  /**
   * Which cells a merge would take, or why it would take none.
   *
   * Measured rather than assumed, because the obvious reading of a selection
   * is wrong twice over:
   *
   * - **`containsNode(cell, true)`, not `anchorNode` and `focusNode`.** A drag
   *   across cells gives one ordinary range whose ends sit in the text of the
   *   first and last cell; Chromium does no whole-cell table selection here.
   *   Asked partly-contained, every cell the drag crossed answers yes, in
   *   either direction — which is the instrument the sheet grid already uses
   *   one format over.
   * - **and the ends have to be in cells of this row.** A drag that begins in
   *   the paragraph *above* a table and ends in its third cell contains all
   *   three cells of that row, and so does `Ctrl+A` over the whole document.
   *   "Every cell hit belongs to one row" is therefore not enough on its own:
   *   without this, selecting a page would silently merge a row nobody
   *   pointed at.
   *
   * And the ordinals have to be **consecutive**, which is not the same as
   * adjacent on the screen. A cell continuing a vertical merge is drawn by the
   * row above and has no element of its own, so the two cells either side of
   * one look neighbouring and are two apart in the file. Merging "them" would
   * either swallow a cell nobody can see or name a different run entirely.
   */
  #mergePoint(): { row: number; from: number; count: number } | { refusal: string } {
    const body = this.preview.body;
    const seam = this.preview.source?.rows;
    const selection = document.getSelection();
    const range = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
    if (!seam?.mergeRefusalAt || !selection || !range || !body.contains(range.commonAncestorContainer)) {
      return { refusal: t('Select two cells or more of one row to merge them.') };
    }

    const hit = [...body.querySelectorAll<HTMLTableCellElement>('td[data-tc], th[data-tc]')].filter((cell) =>
      selection.containsNode(cell, true),
    );
    if (hit.length === 0) return { refusal: t('Select two cells or more of one row to merge them.') };

    /* One row, and the row's own cells: `querySelectorAll` from a row reaches
       down into a table a cell holds, whose cells belong to a grid this is not
       about. */
    const rows = new Set(hit.map((cell) => cell.parentElement));
    if (rows.size > 1) return { refusal: t('Cells can only be merged within one row.') };
    const row = hit[0]!.parentElement as HTMLElement | null;
    const marked = row?.dataset.row;
    if (!row || marked === undefined) {
      return { refusal: t('Cells can only be merged in a table in the body of the document — not in one in a header, a text box or a content control.') };
    }
    if (row.closest('[data-new-row]')) {
      return { refusal: t('This row is one the plan is adding — save the document first, then merge its cells.') };
    }

    /* Both ends of the range inside cells of this row, or the selection
       reached the row from outside and means something else. */
    const endsInRow = (node: Node | null): boolean => {
      const element = node instanceof Element ? node : (node?.parentElement ?? null);
      const cell = element?.closest<HTMLElement>('td[data-tc], th[data-tc]') ?? null;
      return cell !== null && cell.parentElement === row;
    };
    if (!endsInRow(range.startContainer) || !endsInRow(range.endContainer)) {
      return { refusal: t('Select the cells themselves — this selection reaches outside the row.') };
    }

    const ordinals = hit.map((cell) => Number(cell.dataset.tc)).sort((a, b) => a - b);
    const from = ordinals[0]!;
    const count = ordinals[ordinals.length - 1]! - from + 1;
    if (ordinals.length !== count) {
      return { refusal: t('These cells are not next to each other in the file — one between them is part of a merge going down.') };
    }

    /* One gesture, one entry in the plan: the writer drops a merge that
       overlaps another without a word, so the refusal belongs here. */
    const already = this.#merges.some(
      (plan) => plan.row === Number(marked) && from < plan.from + plan.count && plan.from < from + count,
    );
    if (already) return { refusal: t('These cells are merged already — Ctrl+Z takes that back.') };

    const refusal = seam.mergeRefusalAt(Number(marked), from, count);
    return refusal ? { refusal } : { row: Number(marked), from, count };
  }

  /**
   * The same coarse question as `canInsertParagraph`, in the other direction —
   * whether this document's seam can take a paragraph away at all. Where the
   * cursor is, and whether THAT paragraph may go, is answered out loud when
   * the command runs.
   */
  canRemoveParagraph(): boolean {
    return this.preview.source?.paragraphs !== undefined;
  }

  async find(query: FindQuery): Promise<FindResult[]> {
    const root = this.preview.body;
    return searchIn(
      root,
      query,
      (node) => nearestHeading(node) ?? this.doc.name,
      (node) => {
        const holder = node.parentElement;
        if (holder) this.#flow?.scrollTo(holder);
        this.#root?.focus();
      },
    );
  }

  async copySelection(): Promise<ClipboardPayload | null> {
    const text = window.getSelection()?.toString() ?? '';
    if (!text.trim()) return null;
    return plainPayload(text, { editorId: 'org.uleditor.docx', uri: this.doc.uri });
  }

  async paste(): Promise<boolean> {
    return false;
  }

  focus(): void {
    this.#root?.focus();
  }

  beginReading(options: ReadingOptions): ReadingSession {
    this.#reading = true;
    if (this.#root) this.#root.dataset.reading = 'true';
    if (this.#root) this.#flow?.apply(options, this.#root);

    return {
      apply: (next) => {
        if (this.#root) this.#flow?.apply(next, this.#root);
      },
      page: (delta) => this.#flow?.page(delta),
      seek: (fraction) => this.#flow?.seek(fraction),
      /* A heading the plan removed is not a place in the document any more,
         and neither is one joined onto the line above it. */
      outline: () =>
        headingOutline(this.preview.body).filter(
          (entry) => !this.preview.body.querySelector(`#${CSS.escape(entry.id)}`)?.closest('.is-removed, .is-joined'),
        ),
      goTo: (id) => {
        const target = this.preview.body.querySelector(`#${CSS.escape(id)}`);
        /* A heading the plan removed has no box to scroll to. */
        if (target instanceof HTMLElement && !target.closest('.is-removed, .is-joined')) {
          this.#flow?.scrollTo(target);
        }
      },
      onProgress: this.#progressEmitter.event,
      end: () => {
        if (!this.#reading) return;
        this.#reading = false;
        if (!this.#root) return;
        this.#root.dataset.reading = 'false';
        // Outside reading mode the document returns to a scroll in the application colours.
        this.#flow?.apply({ ...(this.#flow.options ?? options), flow: 'scroll' }, this.#root);
        /* Whatever the status was before reading began, not a flat claim of
           read-only — a document with unsaved changes is neither. */
        this.#emitDirty();
      },
    };
  }
}

/** The nearest heading above the hit — a more meaningful trail than a line number. */
function nearestHeading(node: Text): string | null {
  let current: Element | null = node.parentElement;
  while (current) {
    let sibling: Element | null = current.previousElementSibling;
    while (sibling) {
      if (/^h[1-6]$/i.test(sibling.tagName)) return (sibling.textContent ?? '').trim().slice(0, 60);
      sibling = sibling.previousElementSibling;
    }
    current = current.parentElement;
  }
  return null;
}

/* ── Excel ───────────────────────────────────────────────────────────── */

class XlsxPreviewEditor implements EditorInstance {
  #root: HTMLElement | null = null;
  #grid: HTMLElement | null = null;
  #active = 0;
  /** Grids are built lazily — a workbook can hold dozens of sheets. */
  #grids = new Map<number, SheetGrid>();
  /** Where each sheet was scrolled to, so coming back to one is coming back to it. */
  #scrolled = new Map<number, { top: number; left: number }>();

  /** The retyped cells: `sheet:row,col` → what was typed. */
  #edits = new Map<string, string>();
  /**
   * What the typing did to each sheet's formulas, by sheet index — worked out
   * when an edit lands rather than when a cell is drawn, because the grid asks
   * `#shown` once per cell in view and this answers for the whole sheet at once.
   */
  #recalc = new Map<number, Recalculation>();
  #undoStack: Map<string, string>[] = [];
  #redoStack: Map<string, string>[] = [];
  #dirty = false;

  #dirtyEmitter = new Emitter<boolean>();
  #statusEmitter = new Emitter<string>();
  readonly onDirtyChange = this.#dirtyEmitter.event;
  readonly onStatusChange = this.#statusEmitter.event;

  constructor(
    private readonly host: EditorHost,
    private readonly doc: DocumentHandle,
    private readonly workbook: Workbook,
  ) {}

  mount(container: HTMLElement): void {
    const root = document.createElement('div');
    root.className = 'ul-office ul-sheet-book';
    root.tabIndex = 0;

    root.appendChild(
      buildNotes(
        this.workbook.notes,
        this.workbook.convert
          ? t('Cells can be retyped — double-click one. Saving writes a new .xlsx beside the original, which is left untouched.')
          : t('Cells can be retyped — double-click one. Formulas, styles and layout stay as they are.'),
      ),
    );

    const grid = document.createElement('div');
    grid.className = 'ul-sheet-scroll';
    grid.addEventListener('dblclick', this.#onDoubleClick);
    grid.addEventListener('click', this.#onClick);
    root.appendChild(grid);

    const tabs = document.createElement('div');
    tabs.className = 'ul-sheet-tabs';
    this.workbook.sheets.forEach((sheet, index) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = sheet.name;
      button.dataset.active = String(index === 0);
      button.addEventListener('click', () => this.#showSheet(index));
      tabs.appendChild(button);
    });
    root.appendChild(tabs);

    container.appendChild(root);
    this.#root = root;
    this.#grid = grid;

    this.#showSheet(0);
  }

  #showSheet(index: number): void {
    // A link clicked just before would take the person back from the sheet they chose.
    clearTimeout(this.#following);
    const sheet = this.workbook.sheets[index];
    const grid = this.#grid;
    if (!sheet || !grid) return;

    const leaving = this.#grids.get(this.#active);
    if (leaving && this.#active !== index) {
      this.#scrolled.set(this.#active, { top: grid.scrollTop, left: grid.scrollLeft });
      leaving.detach();
    }
    this.#active = index;

    let view = this.#grids.get(index);
    if (!view) {
      view = new SheetGrid(sheet, (key) => this.#shown(index, key));
      this.#grids.set(index, view);
    }
    grid.replaceChildren(view.table);
    const back = this.#scrolled.get(index);
    grid.scrollTop = back?.top ?? 0;
    grid.scrollLeft = back?.left ?? 0;
    view.attach(grid);

    for (const [i, button] of [...(this.#root?.querySelectorAll('.ul-sheet-tabs button') ?? [])].entries()) {
      if (button instanceof HTMLElement) button.dataset.active = String(i === index);
    }

    this.#emitStatus();
  }

  /**
   * What a cell of a sheet shows: what was typed over it if anything was, and
   * the file's value otherwise. The grid asks this of every cell it draws, so a
   * retyped cell that scrolls out of view comes back retyped.
   */
  #shown(index: number, key: string): GridCell | undefined {
    const edited = this.#edits.get(`${index}:${key}`);
    if (edited !== undefined) return { text: edited, kind: typedKind(edited) };
    const cell = this.workbook.sheets[index]?.cells.get(key);
    if (!cell) return undefined;
    if (cell.formula === undefined) return { text: cell.text, kind: cell.kind };
    return shownFormula(cell, key, this.#recalc.get(index));
  }

  unmount(): void {
    showHit(null);
    clearTimeout(this.#following);
    this.#grid?.removeEventListener('dblclick', this.#onDoubleClick);
    this.#grid?.removeEventListener('click', this.#onClick);
    for (const view of this.#grids.values()) view.detach();
    this.#grids.clear();
    this.#root?.remove();
    this.#root = null;
    this.#grid = null;
  }

  /* ── following a link ────────────────────────────────────────────── */

  #following: ReturnType<typeof setTimeout> | undefined;

  /**
   * A click on a link follows it — once it is clear it was not the first half of
   * a double-click, which opens the cell. In a list of shops every cell of a column
   * is a link, and followed at once none of them could be retyped.
   */
  #onClick = (event: MouseEvent): void => {
    clearTimeout(this.#following);
    const anchor = (event.target as HTMLElement | null)?.closest('a.ul-sheet-link');
    if (!anchor) return;
    event.preventDefault();

    const index = this.#active;
    const link = this.workbook.sheets[index]?.links?.get(anchor.closest<HTMLElement>('td[data-ref]')?.dataset.ref ?? '');
    if (!link || event.detail > 1) return;
    // Text marked across a link ends with a click on it.
    const selection = document.getSelection();
    if (event.detail === 1 && selection && !selection.isCollapsed) return;

    const follow = () => this.#follow(link, index);
    // From the keyboard there is no second half to wait for.
    if (event.detail === 0) follow();
    else this.#following = setTimeout(follow, 300);
  };

  #follow(link: CellLink, from: number): void {
    if (link.url !== undefined) {
      const { url, opens, label } = outsideOf(link);
      if (opens) this.host.openExternal?.(url);
      else {
        this.host.notify.show(
          'info',
          t('This link is not opened: only plain https addresses are. It leads to {url}', { url: label }),
        );
      }
      return;
    }

    const { sheet, row, col } = link.place;
    const name = sheet?.toLowerCase();
    const index = name === undefined ? from : this.workbook.sheets.findIndex((s) => s.name.toLowerCase() === name);
    if (index < 0) {
      this.host.notify.show('info', t('There is no sheet called {name} in this workbook.', { name: (sheet ?? '').slice(0, 60) }));
      return;
    }
    if (this.#active !== index) this.#showSheet(index);
    this.#revealCell(row, col);
  }

  /* ── editing the cells ───────────────────────────────────────────── */

  /**
   * A double-click opens **one cell**, exactly as a double-click in Word opens
   * one run. A formula cell is refused with its formula named: the number it
   * shows is a result, and overwriting a result with a literal is the quietest
   * way to destroy a workbook. A single click stays free for selecting.
   */
  #onDoubleClick = (event: MouseEvent): void => {
    const target = (event.target as HTMLElement | null)?.closest('td[data-ref]');
    if (!(target instanceof HTMLElement) || target.isContentEditable) return;

    const sheet = this.workbook.sheets[this.#active];
    const view = this.#grids.get(this.#active);
    const ref = target.dataset.ref ?? '';
    if (!sheet || !ref) return;

    const cell = sheet.cells.get(ref);

    if (sheet.locked) {
      this.host.notify.show(
        'info',
        t('A sheet with more array formulas than this program keeps track of is shown, and not edited.'),
      );
      return;
    }

    /* The old format keeps no formula text — only the number it last worked
       out. Retyping that number is allowed, and it is the conversion warning
       that says the formula itself will not survive; refusing here would
       forbid editing a column of totals for a formula nobody can see. A cell
       an array formula fills is one too, marked or not (`Sheet.arrays`). */
    const [row, col] = ref.split(',').map(Number) as [number, number];
    const formula = cell?.formula ?? arrayAt(sheet, row, col)?.text;
    if (formula) {
      this.host.notify.show(
        'info',
        t('The cell holds a formula (={formula}) — formulas are not edited yet.', { formula }),
      );
      return;
    }

    event.preventDefault();
    const key = `${this.#active}:${ref}`;
    const before = target.textContent ?? '';
    // The words of a link are typed into as words; it is put back round them after.
    target.textContent = before;

    target.contentEditable = 'plaintext-only';
    target.focus();
    document.getSelection()?.selectAllChildren(target);

    const finish = () => {
      target.removeEventListener('blur', finish);
      target.removeEventListener('keydown', onKey);
      target.contentEditable = 'false';

      const after = target.textContent ?? '';
      if (after === before) {
        view?.redraw(target);
        return;
      }
      this.#record(key, after);
      target.dataset.kind = typedKind(after);
    };

    const onKey = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key === 'Escape') {
        keyEvent.stopPropagation();
        target.textContent = before;
        target.blur();
        return;
      }
      // A value ends at Enter — a new line inside a cell is not offered.
      if (keyEvent.key === 'Enter') {
        keyEvent.preventDefault();
        target.blur();
      }
    };

    target.addEventListener('blur', finish);
    target.addEventListener('keydown', onKey);
  };

  #record(key: string, value: string): void {
    this.#undoStack.push(new Map(this.#edits));
    this.#redoStack = [];
    this.#edits.set(key, value);
    this.#settle();
    this.#emitDirty();
  }

  #restore(edits: Map<string, string>): void {
    this.#edits = edits;
    this.#settle();
    this.#emitDirty();
  }

  /**
   * Which numbers on the screen are no longer true, worked out again for every
   * sheet somebody has typed into — and then the page drawn from the answer.
   *
   * It runs when an edit lands rather than when a cell is drawn. The grid asks
   * `#shown` once per cell in view and scrolling asks it thousands of times a
   * second, while a formula's dependants reach the whole sheet, so the answer
   * is worked out once per edit and looked up per cell.
   *
   * **Redrawing is not optional here**, and this is the part an undo already
   * knew: a cell typed into changes a total two rows below it, and only the
   * typed cell is on screen having been changed. Without this the total sits
   * there current-looking until it happens to be scrolled out of the window and
   * back in.
   *
   * The whole workbook in one pass, and an answer for every sheet rather than
   * for the ones typed into: a total on `Sazetak` reading `Cashless!L7` is on
   * a sheet nobody touched, and it is exactly the number that stops being true
   * when `L7` is retyped.
   */
  #settle(): void {
    this.#recalc.clear();

    const typed = new Map<number, Map<string, string>>();
    for (const [at, value] of this.#edits) {
      const cut = at.indexOf(':');
      const index = Number(at.slice(0, cut));
      let sheet = typed.get(index);
      if (!sheet) typed.set(index, (sheet = new Map()));
      sheet.set(at.slice(cut + 1), value);
    }

    if (typed.size > 0) {
      for (const [index, answer] of recalculateBook(this.workbook.sheets, typed, this.workbook.tables)) {
        this.#recalc.set(index, answer);
      }
    }

    /* Only the cells in the page are drawn again; the rest are drawn from the
       same edits and the same answer whenever they scroll in. */
    for (const view of this.#grids.values()) view.refresh();
  }

  #emitDirty(): void {
    const dirty = this.#edits.size > 0;
    if (dirty !== this.#dirty) {
      this.#dirty = dirty;
      this.#dirtyEmitter.fire(dirty);
    }
    this.#emitStatus();
  }

  #emitStatus(): void {
    const sheet = this.workbook.sheets[this.#active];
    if (!sheet) return;
    const base = t('{sheet} · {rows} × {cols} · {cells} cells', {
      sheet: sheet.name,
      rows: sheet.rows,
      cols: columnName(Math.max(0, sheet.cols - 1)),
      cells: sheet.cells.size,
    });
    this.#statusEmitter.fire(
      this.#edits.size > 0 ? `${base} · ${t('{n} edits', { n: this.#edits.size })}` : base,
    );
  }

  isDirty(): boolean {
    return this.#dirty;
  }

  /**
   * The save worked out, not written (ADR 0004): the bytes from the edits as
   * they are now, and what a conversion cannot carry. The shell commits it
   * once the person has answered.
   */
  async prepareSave(target?: SaveTarget): Promise<SavePlan> {
    /* A value still being typed is part of what is saved — measured, a cell
       typed into and saved without leaving it wrote the value it had before.
       The shell does not ask the caret to leave, so the save does. */
    const typing = document.activeElement;
    if (typing instanceof HTMLElement && typing.isContentEditable && this.#root?.contains(typing)) typing.blur();

    /* What is saved is the edits as they are now; what is typed while the
       question stands stays an edit, unsaved, after the save. */
    const written = new Map(this.#edits);

    if (this.workbook.convert) return this.#planConverted(written, target);

    const { archive } = this.workbook;
    if (!archive) throw new Error(t('The workbook cannot be written.'));
    if (this.workbook.kind === 'odf') return this.#planOds(archive, written, target);

    const uri = target?.uri ?? this.doc.uri;

    /* The edits, gathered per sheet part — one part is rewritten per edited
       sheet, everything else passes through untouched. */
    const parts = new Map<string, string>();
    const bySheet = new Map<number, { ref: string; value: string }[]>();
    for (const [key, value] of written) {
      const [indexPart, refPart] = key.split(':') as [string, string];
      const [row, col] = refPart.split(',').map(Number) as [number, number];
      const list = bySheet.get(Number(indexPart)) ?? [];
      list.push({ ref: `${columnName(col)}${row + 1}`, value });
      bySheet.set(Number(indexPart), list);
    }

    for (const [index, edits] of bySheet) {
      const sheet = this.workbook.sheets[index];
      const xml = sheet ? readText(archive, sheet.path) : null;
      if (!sheet || xml === null) continue;
      parts.set(sheet.path, applyCellEdits(xml, findCells(xml), edits));
    }
    const bytes = writeXlsx(archive, parts);

    /* No fidelity warning here for the same reason `DocumentPreviewEditor`
       gives none: only the rewritten elements changed. The stale formula
       caches are handled, not lost — the workbook recalculates when Excel
       opens it. */
    return {
      lost: [],
      commit: async (options?: WriteOptions) => {
        await this.host.fs.writeBytes(uri, bytes, options);

        /* What was saved becomes the new starting point — the archive parts,
           and the cell map the grid draws from. Without this the next save
           would begin from the original parts with an empty edit list and
           quietly revert. */
        const encoder = new TextEncoder();
        for (const [path, xml] of parts) archive[path] = encoder.encode(xml);
        this.#settleWritten(written);
        return { uri, lostFidelity: [] };
      },
    };
  }

  async save(target?: SaveTarget, options?: WriteOptions): Promise<SaveResult> {
    return (await this.prepareSave(target)).commit(options);
  }

  /**
   * The OpenDocument save: the `.ods` it came from, with only the retyped
   * cells changed.
   *
   * A separate method rather than a branch inside the one above, because the
   * two formats disagree about everything except the idea. There, a cell is
   * named `B4` and every sheet is its own part; here a cell's position is
   * wherever the counting has reached, and the whole spreadsheet is one
   * `content.xml` — so the edits carry a sheet ordinal and a row and column,
   * and the writer splits the repeated groups they land in.
   */
  #planOds(archive: Archive, written: Map<string, string>, target?: SaveTarget): SavePlan {
    const uri = target?.uri ?? this.doc.uri;
    const xml = readText(archive, 'content.xml');
    if (xml === null) throw new Error(t('The workbook cannot be written.'));
    if (!odsWritable(xml)) {
      throw new Error(t('This spreadsheet is written in a way this program cannot change safely, so nothing was saved.'));
    }

    const edits: OdsEdit[] = [];
    for (const [key, value] of written) {
      const [indexPart, refPart] = key.split(':') as [string, string];
      const [row, col] = refPart.split(',').map(Number) as [number, number];
      edits.push({ sheet: Number(indexPart), row, col, value });
    }

    const next = applyOdsEdits(xml, edits);
    /* Read back before it goes over the file. The cells are rewritten with the prefixes
       LibreOffice uses, and a file that binds others has them unbound now: saved, it
       would not open again (the review of card 726). */
    const check = new DOMParser().parseFromString(next, 'application/xml');
    if (check.getElementsByTagName('parsererror').length > 0) {
      throw new Error(t('This spreadsheet is written in a way this program cannot change safely, so nothing was saved.'));
    }
    const bytes = writeOdf(archive, next);

    /* No fidelity warning, for the reason the other two in-place saves give
       none: only the rewritten cells changed. */
    return {
      lost: [],
      commit: async (options?: WriteOptions) => {
        await this.host.fs.writeBytes(uri, bytes, options);
        /* What was saved becomes the new starting point — the part and the
           cell map the grid draws from. */
        archive['content.xml'] = new TextEncoder().encode(next);
        this.#settleWritten(written);
        return { uri, lostFidelity: [] };
      },
    };
  }

  /**
   * Saving a workbook that has no file to be written back into.
   *
   * The old binary `.xls` has no safe seam to cut into, so what is saved is a
   * **new `.xlsx` beside the original**, which is left exactly as it was. The
   * first save asks where it should go, defaulting to the same name with the
   * new extension; later saves go back to the same place, so `Ctrl+S` twice
   * does not produce two files.
   *
   * `lost` carries what the conversion cannot bring along, so the shell asks
   * before it happens — the project's central rule, and the one case in this
   * editor where it genuinely applies. Then where: the picker is part of the
   * commit, so the person is asked about the loss first, and a write refused
   * and tried again goes to the same place without asking twice.
   *
   * The new file is built from the cells **with the edits in them**. It used
   * to be built from the cells alone, and the edits were moved into them only
   * after the write — so the first converting save wrote the workbook as it
   * was opened, without what had been typed.
   */
  #planConverted(written: Map<string, string>, target?: SaveTarget): SavePlan {
    const convert = this.workbook.convert!;
    /* The losses are reported only for the save that first writes the new
       file; the second save of the same grid loses nothing new. */
    const first = convert.target === undefined;
    const lost = first ? convert.losses.map((loss) => t(loss)) : [];
    const sheets = this.workbook.sheets.map((sheet, index) => ({
      ...sheet,
      cells: this.#withEdits(sheet.cells, index, written),
    }));
    const bytes = buildXlsx(sheets);
    let chosen = target?.uri ?? convert.target;

    return {
      lost,
      commit: async (options?: WriteOptions) => {
        chosen ??= (await this.#pickConvertTarget()) ?? undefined;
        if (!chosen) throw new DOMException('The save was cancelled.', 'AbortError');

        await this.host.fs.writeBytes(chosen, bytes, options);
        // Where it went, so the next save goes to the same file.
        convert.target = chosen;
        this.#settleWritten(written);
        return { uri: chosen, lostFidelity: lost };
      },
    };
  }

  /** A sheet's cells with the edits for it applied, the sheet's own untouched. */
  #withEdits<C>(cells: Map<string, C>, index: number, written: Map<string, string>): Map<string, C> {
    const next = new Map(cells);
    for (const [key, value] of written) {
      const cut = key.indexOf(':');
      if (Number(key.slice(0, cut)) !== index) continue;
      const ref = key.slice(cut + 1);
      if (value === '') next.delete(ref);
      else next.set(ref, this.#typedCell(value) as unknown as C);
    }
    return next;
  }

  /**
   * After a write: the edits it held go into the cells the grid draws from,
   * and out of the edit list — those, and only those. A cell typed into again
   * while the question stood keeps its newer edit, and the sheet stays
   * unsaved with it.
   */
  #settleWritten(written: Map<string, string>): void {
    for (const [key, value] of written) {
      const [indexPart, refPart] = key.split(':') as [string, string];
      const cells = this.workbook.sheets[Number(indexPart)]?.cells;
      if (!cells) continue;
      if (value === '') cells.delete(refPart);
      else cells.set(refPart, this.#typedCell(value));
    }
    for (const [key, value] of written) {
      if (this.#edits.get(key) === value) this.#edits.delete(key);
    }
    /* The history is of edits now in the file; with nothing typed since, it
       is history of nothing. */
    if (this.#edits.size === 0) {
      this.#undoStack = [];
      this.#redoStack = [];
    }
    this.#emitDirty();
  }

  async #pickConvertTarget(): Promise<string | null> {
    return this.host.fs.pickSaveTarget(convertedName(this.doc.name), ['xlsx']);
  }

  /** A retyped value as the grid and a written file both need it. */
  #typedCell(value: string): { text: string; kind: 'number' | 'date' | 'text'; raw: number | string } {
    const kind = typedKind(value);
    if (kind === 'number') return { text: value, kind, raw: Number(value.replace(',', '.')) };
    return { text: value, kind, raw: value };
  }

  undo(): void {
    const previous = this.#undoStack.pop();
    if (!previous) return;
    this.#redoStack.push(new Map(this.#edits));
    this.#restore(previous);
  }

  redo(): void {
    const next = this.#redoStack.pop();
    if (!next) return;
    this.#undoStack.push(new Map(this.#edits));
    this.#restore(next);
  }

  canUndo(): boolean {
    return this.#undoStack.length > 0;
  }

  canRedo(): boolean {
    return this.#redoStack.length > 0;
  }

  /**
   * Search runs over the data, not over the rendered grid — otherwise it would
   * find only the sheet currently open, which is not what anyone expects.
   */
  async find(query: FindQuery): Promise<FindResult[]> {
    if (!query.query) return [];
    const needle = query.caseSensitive ? query.query : query.query.toLowerCase();
    const results: FindResult[] = [];

    this.workbook.sheets.forEach((sheet, index) => {
      for (const [key, cell] of sheet.cells) {
        if (results.length >= 500) return;
        const haystack = query.caseSensitive ? cell.text : cell.text.toLowerCase();
        if (!haystack.includes(needle)) continue;

        const [row, col] = key.split(',').map(Number) as [number, number];
        results.push({
          label: `${sheet.name}!${columnName(col)}${row + 1}`,
          preview: cell.text.slice(0, 120),
          reveal: () => {
            if (this.#active !== index) this.#showSheet(index);
            this.#revealCell(row, col);
          },
        });
      }
    });

    return results;
  }

  #revealCell(row: number, col: number): void {
    this.#grids.get(this.#active)?.reveal(row, col);
  }

  /**
   * A range off the grid, in two forms at once.
   *
   * **`text/plain` is the browser's own serialisation and has to stay that
   * way.** It is the key the shell matches a paste against: the system
   * clipboard holds whatever the browser put there, and a payload whose text
   * disagreed with it by one character would never be recognised as belonging
   * to it — the structure would be silently dropped on every paste. So the
   * string is left exactly as the selection produced it, row numbers and all.
   *
   * The **table** is built from the cells instead, which is what makes it worth
   * having: `td[data-ref]` is a cell of the sheet, the row-number gutter is not
   * one, and a cell that spans two columns is one value rather than a tab.
   */
  async copySelection(): Promise<ClipboardPayload | null> {
    const selection = window.getSelection();
    const text = selection?.toString() ?? '';
    if (!text.trim()) return null;

    const payload = plainPayload(text, { editorId: 'org.uleditor.xlsx', uri: this.doc.uri });
    const table = this.#selectedCells(selection);
    return table ? { ...payload, 'application/x-uleditor-table': table } : payload;
  }

  /** The selected cells as rows, or nothing if the selection is not in a grid. */
  #selectedCells(selection: Selection | null): { rows: string[][]; headerRow: boolean } | null {
    const root = this.#root;
    if (!selection || selection.rangeCount === 0 || !root) return null;

    const rows: string[][] = [];
    const kinds: string[][] = [];
    for (const tr of root.querySelectorAll('table.ul-sheet tbody tr')) {
      const cells: string[] = [];
      const cellKinds: string[] = [];
      for (const cell of tr.querySelectorAll<HTMLElement>('td[data-ref]')) {
        /* `containsNode` with `partlyContained`, because a selection that
           starts in the middle of one cell and ends in the middle of another
           still means every cell between them. */
        if (!selection.containsNode(cell, true)) continue;
        cells.push(cell.textContent ?? '');
        cellKinds.push(cell.dataset.kind ?? '');
      }
      if (cells.length > 0) {
        rows.push(cells);
        kinds.push(cellKinds);
      }
    }

    if (rows.length === 0) return null;
    return { rows, headerRow: looksLikeHeader(kinds) };
  }

  async paste(): Promise<boolean> {
    return false;
  }

  focus(): void {
    this.#root?.focus();
  }
}

/**
 * Whether the first of these rows is a heading rather than data.
 *
 * A spreadsheet has no such notion — a header row is a convention people keep,
 * not something the format records — so this is a guess, and it is made out of
 * what the cells *are* rather than what they say. Text across the whole of the
 * first row and something that is not text somewhere in the second is the shape
 * of a table with headings: `Month | Amount` over `January | 1.234,50`.
 *
 * Guessing wrong costs one row in the wrong place, and guessing at all is worth
 * it because the alternative is worse. Markdown has no headerless table: the
 * delimiter row is part of the syntax, so a table declared to have no heading
 * arrives with an empty one — a blank strip above the data in every renderer
 * that draws it.
 */
function looksLikeHeader(kinds: string[][]): boolean {
  const [first, second] = kinds;
  if (!first || first.length === 0 || !second || second.length === 0) return false;

  const allText = first.every((kind) => kind === 'text' || kind === '');
  const someNotText = second.some((kind) => kind !== 'text' && kind !== '');
  return allText && someNotText;
}

/* ── provideri ───────────────────────────────────────────────────────── */

export const docxPreviewProvider: EditorProvider = {
  id: 'org.uleditor.docx',
  displayName: 'Word',
  matches: {
    extensions: ['docx'],
    mimeTypes: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  },
  /* `edit` means exactly what the editor can genuinely do: rewrite existing
     text. The layout, the styles and everything else are left alone, and that is
     stated above the document. */
  capabilities: ['view', 'search', 'read', 'edit'],
  priority: 30,

  async createInstance(host: EditorHost, doc: DocumentHandle): Promise<EditorInstance> {
    return new DocumentPreviewEditor(host, doc, renderDocx(await doc.bytes()));
  },
};

export const xlsxPreviewProvider: EditorProvider = {
  id: 'org.uleditor.xlsx',
  displayName: 'Excel',
  matches: {
    extensions: ['xlsx'],
    mimeTypes: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  },
  /* `edit` means exactly what the editor can genuinely do: retype the value of
     a cell. Formulas, styles and layout are left alone, and that is stated
     above the grid. */
  capabilities: ['view', 'search', 'edit'],
  priority: 30,

  async createInstance(host: EditorHost, doc: DocumentHandle): Promise<EditorInstance> {
    return new XlsxPreviewEditor(host, doc, readXlsx(await doc.bytes()));
  },
};

/**
 * The old binary `.xls`, in the same grid — and editable, by conversion.
 *
 * Its own provider rather than a branch of the one above because the two save
 * differently, and that difference is the whole point: this one cannot write
 * back into the file it came from, so saving writes a new `.xlsx` beside it
 * and the original is left untouched. `edit` is therefore honest — the cells
 * really are editable — while the fidelity warning names what the conversion
 * cannot carry, before it carries anything.
 */
export const xlsPreviewProvider: EditorProvider = {
  id: 'org.uleditor.xls',
  displayName: 'Excel 97-2003',
  matches: {
    extensions: ['xls'],
    mimeTypes: ['application/vnd.ms-excel'],
  },
  capabilities: ['view', 'search', 'edit'],
  priority: 30,

  async createInstance(host: EditorHost, doc: DocumentHandle): Promise<EditorInstance> {
    return new XlsxPreviewEditor(host, doc, readXls(await doc.bytes()));
  },
};

/**
 * OpenDocument text — in the same reading room, and written back into itself.
 *
 * The same view a `.docx` gets, and now the same editor over it: text is
 * retyped in place, the `.odt` it came from is what a save writes, and every
 * byte outside the rewritten text is carried across untouched. What it takes to
 * do that in a format where the formatting is an ancestor rather than a sibling
 * is in [`odt-edit.ts`](./odt-edit.ts); what it takes to be sure the piece on
 * screen is the piece in the file is in `pairPieces`.
 */
export const odtPreviewProvider: EditorProvider = {
  id: 'org.uleditor.odt',
  displayName: 'OpenDocument Text',
  matches: {
    extensions: ['odt', 'ott'],
    mimeTypes: ['application/vnd.oasis.opendocument.text'],
  },
  /* `read` as well as `edit`, and for the same reason a `.docx` claims both:
     the reading room is the same room, and it is reached from the same view. */
  capabilities: ['view', 'search', 'read', 'edit'],
  priority: 30,

  async createInstance(host: EditorHost, doc: DocumentHandle): Promise<EditorInstance> {
    return new DocumentPreviewEditor(host, doc, readOdt(await doc.bytes()));
  },
};

/**
 * OpenDocument spreadsheet — in the grid, and written back into itself.
 *
 * Its own provider rather than a branch of the `.xlsx` one because the two save
 * differently even though both save in place: one cell in an `.xlsx` is named
 * `B4` and lives in its own sheet part, while one in an `.ods` has no name at
 * all and its position has to be counted out of the repeat attributes in a
 * single `content.xml`. See `#saveOds`.
 */
export const odsPreviewProvider: EditorProvider = {
  id: 'org.uleditor.ods',
  displayName: 'OpenDocument Spreadsheet',
  matches: {
    extensions: ['ods', 'ots'],
    mimeTypes: ['application/vnd.oasis.opendocument.spreadsheet'],
  },
  capabilities: ['view', 'search', 'edit'],
  priority: 30,

  async createInstance(host: EditorHost, doc: DocumentHandle): Promise<EditorInstance> {
    return new XlsxPreviewEditor(host, doc, readOds(await doc.bytes()));
  },
};

/**
 * The old binary Word — shown, not written.
 *
 * The same reading room as the `.odt` above and for the same reason: the
 * `Preview` [`readDoc`](./doc.ts) hands over carries no seam to write into, so
 * no `edit` is claimed. Its own provider rather than a branch of the `.docx`
 * one because nothing about the two formats is shared but the word Word.
 */
export const docPreviewProvider: EditorProvider = {
  id: 'org.uleditor.doc',
  displayName: 'Word 97-2003',
  matches: {
    extensions: ['doc'],
    mimeTypes: ['application/msword'],
  },
  capabilities: ['view', 'search', 'read'],
  priority: 30,

  async createInstance(host: EditorHost, doc: DocumentHandle): Promise<EditorInstance> {
    return new DocumentPreviewEditor(host, doc, readDoc(await doc.bytes()));
  },
};

/**
 * Rich Text — shown, not written.
 *
 * The same reading room again, and the third format to land in it from a
 * completely different direction: a `.docx` is XML in a ZIP, a `.doc` is a
 * compound file of byte offsets, and an `.rtf` is a stream of instructions with
 * no structure at all until it has been read from the first byte. All three end
 * as paragraphs, and one view draws them.
 *
 * `.doc` is deliberately absent from `extensions` even though a good number of
 * files with that name are Rich Text underneath. The bytes decide that, not the
 * list: detection reads the signature, hands the tab the `rtf` format, and the
 * shell arrives here having already answered the question.
 */
export const rtfPreviewProvider: EditorProvider = {
  id: 'org.uleditor.rtf',
  displayName: 'Rich Text',
  matches: {
    extensions: ['rtf'],
    mimeTypes: ['application/rtf', 'text/rtf'],
  },
  capabilities: ['view', 'search', 'read'],
  priority: 30,

  async createInstance(host: EditorHost, doc: DocumentHandle): Promise<EditorInstance> {
    return new DocumentPreviewEditor(host, doc, readRtf(await doc.bytes()));
  },
};

export { readXls } from './xls.js';
export { readDoc, parseDoc } from './doc.js';
export { readRtf, parseRtf } from './rtf.js';
export { readOds, readOdt } from './odf.js';
export { DocumentPreviewEditor, XlsxPreviewEditor };
