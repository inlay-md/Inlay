// SPDX-License-Identifier: Apache-2.0
/**
 * The licence check has to fail when it could not look (T4): a list that is missing, empty or cut
 * short holds no forbidden licence either. The script runs as in CI, with a stand-in for `pnpm`.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { repoRoot } from './lib/deps.mjs';

let bin = '';
beforeAll(() => {
  bin = mkdtempSync(join(tmpdir(), 'inlay-licenses-'));
  const script = `#!/bin/sh
case " $* " in *" --prod "*) printf '%s' "$SHIPPED" ;; *) printf '%s' "$ALL" ;; esac
[ -n "$COMPLAINT" ] && echo "$COMPLAINT" >&2
exit "\${STATUS:-0}"
`;
  writeFileSync(join(bin, 'pnpm'), script);
  chmodSync(join(bin, 'pnpm'), 0o755);
});
afterAll(() => rmSync(bin, { recursive: true, force: true }));

const list = (...packages) =>
  JSON.stringify(
    Object.groupBy(
      packages.map(([name, license]) => ({ name, license, versions: ['1.0.0'], paths: [] })),
      ({ license }) => license,
    ),
  );
const GOOD = list(['one', 'MIT'], ['two', 'ISC']);

/** What a script says and how it ends when `pnpm licenses` answers like this. */
function run([script, ...args], { all = GOOD, shipped = GOOD, status = 0, complaint = '' }) {
  const env = { ALL: all, SHIPPED: shipped, STATUS: String(status), COMPLAINT: complaint };
  const result = spawnSync(process.execPath, [join(repoRoot, script), ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env, PATH: `${bin}${delimiter}${process.env.PATH}` },
  });
  return { status: result.status, output: result.stdout + result.stderr };
}
const check = (answers) => run(['scripts/check-licenses.mjs'], answers);

describe('the licence check', () => {
  it('passes a list of allowed licences', () => {
    const { status, output } = check({});
    expect(output).toContain('2 npm packages scanned, 2 shipped');
    expect(status).toBe(0);
  });

  it('fails on a forbidden licence', () => {
    const { status, output } = check({ all: list(['one', 'MIT'], ['tool', 'GPL-3.0-only']) });
    expect(status).toBe(1);
    expect(output).toContain('tool@1.0.0: GPL-3.0-only');
  });

  it.fails.each([
    ['fails', { all: '', shipped: '', status: 1, complaint: 'ERR_PNPM_SOMETHING' }],
    ['fails after a part of the list', { status: 1, complaint: 'ERR_PNPM_SOMETHING' }],
    ['prints nothing', { all: '', shipped: '' }],
    ['finds nothing', { all: 'No licenses in packages found', shipped: 'No licenses found' }],
    ['prints an empty list', { all: '{}', shipped: '{}' }],
    ['lists nothing that is shipped', { shipped: '{}' }],
    ['lists our own packages only', { all: list(['@inlay-md/editor', 'Apache-2.0']) }],
  ])('fails when pnpm %s', (_name, answers) => {
    const { status, output } = check(answers);
    expect(output).not.toContain('License check passed');
    expect(output).toMatch(/could not list the npm packages|no npm packages/i);
    if (answers.complaint) expect(output).toContain(answers.complaint);
    expect(status).toBe(1);
  });

  it('fails when the list is broken', () => {
    const { status, output } = check({ all: GOOD.slice(0, -9) });
    expect(output).not.toContain('License check passed');
    expect(status).toBe(1);
  });
});

it.fails('the notices are not compared with a list that is missing', () => {
  const { status, output } = run(['scripts/gen-third-party-notices.mjs', '--check'], {
    shipped: '',
    status: 1,
    complaint: 'ERR_PNPM_SOMETHING',
  });
  expect(output).toContain('ERR_PNPM_SOMETHING');
  expect(status).toBe(1);
});
