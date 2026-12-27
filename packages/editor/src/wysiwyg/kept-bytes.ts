// SPDX-License-Identifier: Apache-2.0
/**
 * What an edit leaves alone keeps its bytes inside the edited block too (ADR-0077). The editor
 * can hold a block and still write it in another way that means the same: `&amp;` as `&`, a bare
 * `*` as `\*`, and a tag like `<c2pa:manifest>`, which is an autolink for Markdown, as a link with
 * brackets. So the difference the edit makes to what the editor writes is carried over to what
 * stands on disk: a merge of the two, with what the editor wrote before the edit as their base.
 */

/**
 * More differences than this are not looked for; the block is then written as the editor writes
 * it. The search takes time and memory with their square.
 */
const MAX_DIFFERENCES = 1_000;

/**
 * How much text (UTF-16 units) is merged in one splice, the definitions each block is compared with
 * included. A block is written and parsed several times for it, on the way of every save.
 */
export const MAX_MERGE = 64 * 1024;

/**
 * A line that may begin with a definition of a link or a footnote, in a list or a quote too, and
 * with a second one behind the label of a footnote.
 */
const DEFINITION =
  /^[ \t>*+\-\d.)]*\[((?:\\[\s\S]|[^[\]\\]){1,999})\]:(?:[ \t>*+\-\d.)]*\[((?:\\[\s\S]|[^[\]\\]){1,999})\]:)?/gm;

/** The labels a text may define. One too many does no harm: the editor's own form is then written. */
export function labelsIn(text: string): string[] {
  return [...text.matchAll(DEFINITION)]
    .flatMap(([, first, second]) => [first, second])
    .filter((label) => label !== undefined)
    .map((label) => label.replace(/[ \t]*(?:\r\n?|\n)[ \t>]*/g, ' '));
}

/**
 * Definitions for these labels, to stand in front of a block. Whether `[text]` is a link, a picture
 * or a footnote is decided by them, wherever they stand in the document.
 */
export function definitionsOf(labels: Iterable<string>): string {
  return [...new Set(labels)].map((label) => `[${label}]: x\n\n`).join('');
}

/**
 * For every character of `a` the place of the same one in `b`, or -1: a shortest edit script
 * (Myers 1986). Null when the texts are too different.
 */
function matches(a: string, b: string): Int32Array | null {
  const to = new Int32Array(a.length).fill(-1);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) to[start] = start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) to[--endA] = --endB;
  const n = endA - start;
  const m = endB - start;
  if (n === 0 || m === 0) return to;

  const limit = Math.min(n + m, MAX_DIFFERENCES);
  // The furthest x on each diagonal k = x - y, and a copy of what each round started from.
  const furthest = new Int32Array(2 * limit + 3);
  const rounds: Int32Array[] = [];
  const at = (from: Int32Array, d: number, k: number) => from[d + 1 + k] ?? 0;
  const down = (from: Int32Array, d: number, k: number) =>
    k === -d || (k !== d && at(from, d, k - 1) < at(from, d, k + 1));
  for (let d = 0; d <= limit; d++) {
    const from = furthest.slice(limit - d, limit + d + 3);
    rounds.push(from);
    for (let k = -d; k <= d; k += 2) {
      let x = down(from, d, k) ? at(from, d, k + 1) : at(from, d, k - 1) + 1;
      while (x < n && x - k < m && a[start + x] === b[start + x - k]) x++;
      furthest[limit + 1 + k] = x;
      if (x !== n || x - k !== m) continue;
      // Back along the rounds: what lies on a diagonal is the same in both.
      let diagonal = k;
      for (let round = d; round >= 0; round--) {
        const before = rounds[round] as Int32Array;
        const isDown = down(before, round, diagonal);
        const previous = diagonal + (isDown ? 1 : -1);
        const entry = isDown ? at(before, round, previous) : at(before, round, previous) + 1;
        while (x > entry) to[start + --x] = start + x - diagonal;
        x = isDown ? entry : entry - 1;
        diagonal = previous;
      }
      return to;
    }
  }
  return null;
}

/** What to write where the edit and the file both differ from what the editor wrote before. */
function both(was: string, stands: string, now: string, winner: 'disk' | 'after'): string {
  // The edit only added something in front of it or behind it: `&amp;` and then the letter.
  if (now.startsWith(was)) return stands + now.slice(was.length);
  if (now.endsWith(was)) return now.slice(0, now.length - was.length) + stands;
  return winner === 'disk' ? stands : now;
}

/** `disk` with the changes that lead from `before` to `after`. */
export function merge(
  disk: string,
  before: string,
  after: string,
  winner: 'disk' | 'after' = 'after',
): string | null {
  const toDisk = matches(before, disk);
  const toAfter = matches(before, after);
  if (!toDisk || !toAfter) return null;
  let out = '';
  let [b, d, a] = [0, 0, 0];
  for (let i = 0; i <= before.length; i++) {
    const inDisk = i < before.length ? (toDisk[i] as number) : disk.length;
    const inAfter = i < before.length ? (toAfter[i] as number) : after.length;
    if (inDisk < 0 || inAfter < 0) continue;
    const was = before.slice(b, i);
    const stands = disk.slice(d, inDisk);
    const now = after.slice(a, inAfter);
    out += was === stands ? now : both(was, stands, now, winner);
    out += before.slice(i, i + 1);
    [b, d, a] = [i + 1, inDisk + 1, inAfter + 1];
  }
  return out;
}

/**
 * The block after an edit: `after` is what the editor writes now, `before` what it wrote for the
 * block as it was loaded, `disk` what stands in the file. `after` itself when they cannot be
 * merged or the merged text would not mean the same.
 */
export function keepBytes(
  disk: string,
  before: string,
  after: string,
  meansTheSame: (a: string, b: string) => boolean,
): string {
  if (disk === before) return after;
  // The file first: what the editor changed in the same place may only be its way of writing,
  // such as an underline as long as the heading.
  for (const winner of ['disk', 'after'] as const) {
    const merged = merge(disk, before, after, winner);
    if (merged === null || merged === after) return after;
    if (meansTheSame(merged, after)) return merged;
  }
  return after;
}
