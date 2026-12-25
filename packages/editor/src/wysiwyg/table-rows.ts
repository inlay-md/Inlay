// SPDX-License-Identifier: Apache-2.0
/**
 * The rows of a table as they were written (MH-40, ADR-0067). A table is written as a whole when
 * one cell changed, and no set of style switches covers how people write tables: lined up by
 * display width, a pipe on one side only, one row out of line. So every row carries its line.
 * A row nobody touched is written with it, and in a row that changed only the changed cells are.
 *
 * GFM allows rows that are shorter or longer than the header; ProseMirror's tables have to be
 * regular. The rows are filled up with empty cells when the document is loaded, always at the
 * end. (prosemirror-tables does it with the first edit otherwise, and puts the cell in front
 * when only the header is short.) `count` tells such a cell from one that was written.
 */
import type { Node as ProseNode } from '@milkdown/kit/prose/model';
import type { Root as MdastRoot, Table, TableRow } from 'mdast';
import {
  type Align,
  alignOf,
  delimiterCell,
  fill,
  fillSide,
  measureOf,
  PLAIN_START,
  sniffTableStyle,
  type TableStyle,
} from './table-style.ts';

export class RowOrigin {
  /** The cells the editor made. Private: ProseMirror compares attributes in depth. */
  #cells: readonly ProseNode[] | null = null;

  constructor(
    /** The line, without what the container puts in front of it. */
    readonly text: string,
    /** How many cells it has. */
    readonly count: number,
  ) {}

  keep(row: ProseNode): void {
    this.#cells = row.content.content.slice(0, this.count);
  }

  /** For the writer: the line of a row and which of its cells are still the ones in it. */
  source(row: ProseNode): RowSource | null {
    if (!this.#cells) return null;
    const same = this.#cells.map((cell, i) => row.maybeChild(i)?.content.eq(cell.content) === true);
    return { text: this.text, count: this.count, same };
  }
}

export type TableOrigin = {
  style: TableStyle;
  delimiter: string;
  /** Cells in the longest row, which is how many every row has in the editor. */
  width: number;
};

/** What the writer needs to know about a row. */
export type RowSource = {
  text: string;
  count: number;
  /** For each of its cells: nobody changed it. */
  same: boolean[];
};

type Tree = { type: string; children?: Tree[] };
export type MarkedTable = Table & { origin?: TableOrigin | null };
export type MarkedRow = TableRow & { origin?: RowOrigin | RowSource | null };

const CONTAINER_PREFIX = /^[ \t>]*/;

function lineAt(text: string, offset: number): { start: number; end: number } {
  const start =
    Math.max(text.lastIndexOf('\n', offset - 1), text.lastIndexOf('\r', offset - 1)) + 1;
  const length = text.slice(offset).search(/[\r\n]/);
  return { start, end: length < 0 ? text.length : offset + length };
}

/** Notes on every table in `tree` how it is written. */
export function markTables(tree: MdastRoot, text: string): void {
  const mark = (table: MarkedTable, top: boolean) => {
    const lines: string[] = [];
    const [head] = table.children;
    const headEnd = head?.position?.end.offset;
    if (!head || headEnd == null) return;
    const lineOf = (offset: number, first: boolean) => {
      const { start, end } = lineAt(text, offset);
      const line = text.slice(first ? offset : start, end);
      // In a container the prefix is written by the container; at the top the indent is ours.
      return top && !first ? line : line.replace(first ? /^[ \t]*/ : CONTAINER_PREFIX, '');
    };
    for (const [i, row] of table.children.entries()) {
      const start = row.position?.start.offset;
      if (start == null) return;
      const line = lineOf(start, i === 0);
      lines.push(line);
      if (i === 0) {
        let next = lineAt(text, start).end;
        next += text.startsWith('\r\n', next) ? 2 : 1;
        lines.push(lineOf(next, false));
      }
      (row as MarkedRow).origin = new RowOrigin(line, row.children.length);
    }
    const style = sniffTableStyle(lines);
    if (!style) return;
    const width = Math.max(...table.children.map((row) => row.children.length));
    table.origin = { style, delimiter: lines[1] ?? '', width };
  };
  const walk = (node: Tree, top: boolean) => {
    for (const child of node.children ?? []) {
      if (child.type === 'table') mark(child as unknown as MarkedTable, top);
      else walk(child, false);
    }
  };
  walk(tree as unknown as Tree, true);
}

/** Notes the cells the editor made of the rows, to tell later which of them changed. */
export function keepCells(block: ProseNode): void {
  const keep = (node: ProseNode) => {
    if (node.attrs.origin instanceof RowOrigin) node.attrs.origin.keep(node);
    return !node.isTextblock;
  };
  if (keep(block)) block.descendants(keep);
}

export const rowSource = (row: ProseNode): RowSource | null =>
  row.attrs.origin instanceof RowOrigin ? row.attrs.origin.source(row) : null;

/** Takes off the empty cells a row was filled up with, as long as the table has its columns. */
export function withoutFilling(
  cells: string[],
  row: RowSource | null | undefined,
  table: TableOrigin | null | undefined,
): string[] {
  if (!row || !table || cells.length !== table.width) return cells;
  let end = cells.length;
  while (end > row.count && cells[end - 1] === '') end--;
  return cells.slice(0, end);
}

interface Line {
  /** Pipes at the ends. */
  open: boolean;
  close: boolean;
  /** White space in front of the first pipe and behind the last one. */
  before: string;
  after: string;
  cells: string[];
}

function splitLine(text: string): Line {
  const before = /^[ \t]*/.exec(text)?.[0] ?? '';
  const after = /[ \t]*$/.exec(text.slice(before.length))?.[0] ?? '';
  const body = text.slice(before.length, text.length - after.length);
  const cells = body.split(/(?<!\\)\|/);
  const open = cells.length > 1 && cells[0] === '';
  const close = cells.length > (open ? 2 : 1) && cells.at(-1) === '';
  return {
    open,
    close,
    before,
    after,
    cells: cells.slice(open ? 1 : 0, close ? -1 : undefined),
  };
}

const joinLine = ({ open, close, before, after, cells }: Line): string =>
  `${before}${open ? '|' : ''}${cells.join('|')}${close ? '|' : ''}${after}`;

/** `cells` with `added` behind them; without a pipe at the end no space is left there. */
function extend(cells: string[], added: readonly string[], pad: string, close: boolean): string[] {
  if (added.length === 0) return cells;
  if (close) return [...cells, ...added.map((cell) => pad + cell + pad)];
  const last = `${cells.at(-1)?.trimEnd() ?? ''}${pad}`;
  return [...cells.slice(0, -1), last, ...added.map((cell) => pad + cell + pad)].map(
    (cell, i, all) => (i === all.length - 1 ? cell.trimEnd() : cell),
  );
}

/**
 * The table with every untouched row on its own line; null when it has to be written anew: its
 * columns changed, or it is lined up and a text no longer fits.
 */
export function writeRows(
  rows: readonly string[][],
  sources: readonly (RowSource | null)[],
  align: readonly Align[],
  origin: TableOrigin,
): string | null {
  const { style } = origin;
  const measure = measureOf(style);
  const [head] = sources;
  if (!head || splitLine(head.text).cells.length !== head.count) return null;
  const pad = style.padding ? ' ' : '';
  const columns = splitLine(head.text).cells.map(measure);
  let fits = true;
  const sideOf = (i: number, open: boolean): Align => fillSide(align[i], i, open);

  /** `value` in the place of `cell`, in the same room when it has any to spare. */
  const refill = (cell: string, value: string, i: number, last: boolean, open: boolean): string => {
    const old = cell.trim();
    const left = old ? (/^[ \t]*/.exec(cell)?.[0].length ?? 0) : pad.length;
    const right = old ? (/[ \t]*$/.exec(cell)?.[0].length ?? 0) : pad.length;
    const [padLeft, padRight] = [Math.min(left, 1), Math.min(right, 1)];
    const ends = (text: string) => ' '.repeat(padLeft) + text + ' '.repeat(padRight);
    const spare = old ? left - padLeft + (right - padRight) : measure(cell) - 2 * pad.length;
    if (last || (!style.aligned && spare <= 0)) return ends(value);
    const room = measure(cell) - padLeft - padRight;
    if (measure(value) > room) {
      fits = false;
      return ends(value);
    }
    // Filled where it was filled before; the column's alignment decides when it was full.
    const side: Align =
      spare <= 0 || !old
        ? sideOf(i, open)
        : right > padRight
          ? left > padLeft
            ? 'center'
            : 'left'
          : 'right';
    return ends(fill(value, side, room, measure));
  };

  /** Closes the ends of a changed row where it would be read as something else without. */
  const safe = (line: Line, values: readonly string[]): string => {
    if (!line.open && !PLAIN_START.test(values[0] ?? '')) {
      line.open = true;
      line.cells[0] = `${pad}${line.cells[0]?.trimStart() ?? ''}`;
    }
    if (!line.close && values.at(-1) === '') line.close = true;
    return joinLine(line);
  };

  const written = rows.map((values, r): string | null => {
    const source = sources[r];
    if (!source) {
      // A new row, or one that came from elsewhere.
      const cells = values.map((value, i) => {
        const room = (columns[i] ?? 0) - 2 * pad.length;
        if (!style.aligned) return pad + value + pad;
        if (measure(value) > room) fits = false;
        return pad + fill(value, sideOf(i, style.outerPipes), room, measure) + pad;
      });
      const line = {
        open: style.outerPipes,
        close: style.outerPipes,
        before: '',
        after: '',
        cells,
      };
      if (!line.close) cells.push((cells.pop() ?? '').trimEnd());
      if (!line.open) cells[0] = (cells[0] ?? '').trimStart();
      return safe(line, values);
    }
    if (values.length === source.count && source.same.every(Boolean)) return source.text;
    const line = splitLine(source.text);
    if (line.cells.length !== source.count) return null;
    const cells = line.cells.map((cell, i) =>
      source.same[i]
        ? cell
        : refill(cell, values[i] ?? '', i, i === source.count - 1 && !line.close, line.open),
    );
    line.cells = extend(cells, values.slice(source.count), pad, line.close);
    return safe(line, values);
  });
  if (written.includes(null) || (style.aligned && !fits)) return null;

  const delimiter = splitLine(origin.delimiter);
  const count = rows[0]?.length ?? 0;
  if (delimiter.cells.length !== head.count) return null;
  const kept = delimiter.cells.map((cell, i) =>
    alignOf(cell.trim()) === (align[i] ?? null)
      ? cell
      : cell.replace(/[:-]+/, (dashes) => delimiterCell(align[i], dashes.length)),
  );
  const added = Array.from({ length: Math.max(0, count - head.count) }, (_, i) =>
    delimiterCell(align[head.count + i], 3),
  );
  delimiter.cells = extend(kept, added, style.delimiterPadding ? ' ' : '', delimiter.close);
  const [first, ...rest] = written as string[];
  return [first?.trimStart(), joinLine(delimiter), ...rest].join('\n');
}
