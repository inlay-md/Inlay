// SPDX-License-Identifier: Apache-2.0
/**
 * How a table is written (finding C12). mdast-util-gfm-table has two switches and always writes
 * its own delimiter row and outer pipes, so typing in one cell rewrote every line of a compact
 * table. The style is read from the table's own source; a table nobody lined up is written back
 * line by line, one that is lined up stays so.
 */
import type { Table, TableCell } from 'mdast';
import type { Handle } from 'mdast-util-to-markdown';

export interface TableStyle {
  /** A space between the pipes and the text. */
  padding: boolean;
  /** The pipes stand under each other, and cells are filled up for that. */
  aligned: boolean;
  /** Pipes at the start and the end of a line. */
  outerPipes: boolean;
  /** The same space in the delimiter row, which many write without (`|---|`). */
  delimiterPadding: boolean;
  /** The delimiter cells as written, without white space. */
  delimiters: string[];
}

export const DEFAULT_TABLE_STYLE: TableStyle = {
  padding: true,
  aligned: true,
  outerPipes: true,
  delimiterPadding: true,
  delimiters: [],
};

const DELIMITER_ROW = /^\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?$/;

/** Splits a row at its pipes; an escaped pipe is text, also in code. */
const cellsOf = (line: string): string[] => line.split(/(?<!\\)\|/);
const pipesOf = (line: string): number[] =>
  [...line.matchAll(/(?<!\\)\|/g)].map((match) => match.index);

/** The style of the first table in `lines` (quote markers removed); null when there is none. */
export function sniffTableStyle(lines: readonly string[]): TableStyle | null {
  const at = lines.findIndex(
    (line, i) => i > 0 && line.includes('|') && DELIMITER_ROW.test(line.trim()),
  );
  if (at < 1) return null;
  const rows: string[] = [];
  for (let i = at - 1; i < lines.length; i++) {
    const line = (lines[i] ?? '').trim();
    if (!line.includes('|')) break;
    rows.push(line);
  }
  const head = rows[0] ?? '';
  const delimiter = rows[1] ?? '';
  const text = rows.filter((_row, i) => i !== 1);
  const outerPipes = head.startsWith('|');
  const inner = (line: string) =>
    cellsOf(line).slice(outerPipes ? 1 : 0, outerPipes ? -1 : undefined);
  // Without outer pipes the ends of a line say nothing about padding: they count as padded.
  const filled = text
    .flatMap((row) => {
      const cells = inner(row);
      return outerPipes
        ? cells
        : cells.map((cell, i) => (i ? '' : ' ') + cell + (i < cells.length - 1 ? '' : ' '));
    })
    .filter((cell) => cell.trim() !== '');
  // Space on one side only is what lines up an unpadded table.
  const padded = filled.filter((cell) => /^[ \t].*[ \t]$/.test(cell)).length;
  const positions = pipesOf(head).join();
  return {
    padding: padded * 2 > filled.length,
    // Pipes under each other prove nothing when every cell happens to have the same width.
    aligned:
      rows.every((row) => pipesOf(row).join() === positions) &&
      filled.some((cell) => /^ {2}| {2}$|^\S.* $|^ .*\S$/.test(cell)),
    outerPipes,
    delimiterPadding: /[ \t]/.test(delimiter),
    delimiters: inner(delimiter).map((cell) => cell.trim()),
  };
}

type Align = 'left' | 'right' | 'center' | null | undefined;

const alignOf = (cell: string): Align => {
  const left = cell.startsWith(':');
  const right = cell.endsWith(':');
  if (left && right) return 'center';
  return left ? 'left' : right ? 'right' : null;
};

/** A delimiter cell `width` characters wide. */
function delimiterCell(align: Align, width: number): string {
  const left = align === 'left' || align === 'center' ? ':' : '';
  const right = align === 'right' || align === 'center' ? ':' : '';
  return left + '-'.repeat(Math.max(1, width - left.length - right.length)) + right;
}

function fill(cell: string, align: Align, width: number): string {
  const room = Math.max(0, width - cell.length);
  if (align === 'right') return ' '.repeat(room) + cell;
  if (align !== 'center') return cell + ' '.repeat(room);
  const before = Math.floor(room / 2);
  return ' '.repeat(before) + cell + ' '.repeat(room - before);
}

/** Without a pipe in front, a row can only start with something that is nothing else in Markdown. */
const PLAIN_START = /^(?!\d+[.)])[\p{L}\p{N}]/u;

export function writeTable(
  rows: readonly string[][],
  align: readonly Align[],
  style: TableStyle,
): string {
  const [head = [], ...body] = rows;
  // A row may be longer than the header; the header decides how many columns the table has, and
  // the delimiter row has to match it or the text is no table.
  const columns = Math.max(...rows.map((row) => row.length), 1);
  const outerPipes =
    style.outerPipes ||
    head.length < 2 ||
    rows.some((row) => !PLAIN_START.test(row[0] ?? '') || (row.at(-1) ?? '') === '');
  const space = style.padding ? ' ' : '';
  const delimiterSpace = style.delimiterPadding ? ' ' : '';
  // A delimiter cell takes the space it does not leave.
  const extra = 2 * (space.length - delimiterSpace.length);
  const widths = Array.from({ length: columns }, (_, i) => {
    const text = Math.max(...rows.map((row) => row[i]?.length ?? 0));
    const least = Math.min(3, style.delimiters[i]?.length ?? 3) - extra;
    return Math.max(text, least, 1);
  });
  const line = (cells: readonly string[], pad: string) => {
    const joined = cells.join(`${pad}|${pad}`);
    return outerPipes ? `|${pad}${joined}${pad}|` : joined.trimEnd();
  };
  const cell = (value: string, i: number) =>
    style.aligned ? fill(value, align[i], widths[i] ?? 0) : value;
  const delimiters = widths.slice(0, Math.max(head.length, 1)).map((width, i) => {
    if (style.aligned) return delimiterCell(align[i], width + extra);
    const written = style.delimiters[i];
    return written && alignOf(written) === (align[i] ?? null)
      ? written
      : delimiterCell(align[i], 3);
  });
  return [
    line(head.map(cell), space),
    line(delimiters, delimiterSpace),
    ...body.map((row) => line(row.map(cell), space)),
  ].join('\n');
}

/** A table node carries the style it is to be written with; see `BlockTransformer.serialize`. */
export interface StyledTable extends Table {
  style?: TableStyle;
}

/** Replaces the table handler of remark-gfm; its cell handler still escapes the text. */
export const tableHandler: Handle = (node: StyledTable, _parent, state, info) => {
  const exit = state.enter('table');
  const rows = node.children.map((row) => {
    const leave = state.enter('tableRow');
    const cells = row.children.map((cell: TableCell) => state.handle(cell, row, state, info));
    leave();
    return cells;
  });
  exit();
  return writeTable(rows, node.align ?? [], node.style ?? DEFAULT_TABLE_STYLE);
};
