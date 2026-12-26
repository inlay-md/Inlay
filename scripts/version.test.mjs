// SPDX-License-Identifier: Apache-2.0
/** One version (T2, ADR-0047). The script runs as in CI, on a small copy of the files it knows. */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { repoRoot } from './lib/deps.mjs';

const YML = 'apps/macos/project.yml';
const RENDER = 'packages/md-render/src/index.ts';
let root = '';
const write = (file, text) => {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), text);
};
const read = (file) => readFileSync(join(root, file), 'utf8');

function run(...args) {
  const script = join(repoRoot, 'scripts/version.mjs');
  const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
  return { status: result.status, output: result.stdout + result.stderr };
}
const check = () => run('--check', '--root', root);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'inlay-version-'));
  write('package.json', '{ "version": "1.2.3" }\n');
  write(YML, '    A: 1\n    MARKETING_VERSION: 1.2.3\n    CURRENT_PROJECT_VERSION: 7\n');
  write(RENDER, "const a = 1;\nexport const MD_RENDER_VERSION = '1.2.3';\nconst b = '1.2.3';\n");
  write('CHANGELOG.md', '# Changelog\n\n## Unreleased\n');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('the version check', () => {
  it.fails('finds one version in this repository', () => {
    expect(run('--check')).toMatchObject({ status: 0 });
  });

  it('passes when all agree', () => {
    expect(check()).toEqual({ status: 0, output: 'Version 1.2.3 everywhere.\n' });
  });

  it.each([
    ['package.json', '{ "version": "1.2.4" }', 'package.json says 1.2.4'],
    [YML, '    MARKETING_VERSION: 1.2.2\n', `${YML}: 1.2.2, but package.json says 1.2.3`],
    [RENDER, "export const MD_RENDER_VERSION = '1.2.3-m1';\n", `${RENDER}: 1.2.3-m1`],
    [YML, '    CURRENT_PROJECT_VERSION: 7\n', `${YML}: 0 places`],
    [YML, '  MARKETING_VERSION: 1.2.3\n    MARKETING_VERSION: 1.2.3\n', `${YML}: 2 places`],
    [RENDER, "export const VERSION = '1.2.3';\n", `${RENDER}: 0 places`],
    ['CHANGELOG.md', '# Changelog\n\n## 1.2.2 (2026-01-01)\n', 'CHANGELOG.md: no section'],
  ])('fails when %s is wrong: %j', (file, text, message) => {
    write(file, text);
    const { status, output } = check();
    expect(output).toContain(message);
    expect(status).toBe(1);
  });

  it('names every place that differs', () => {
    write('package.json', '{ "version": "3.0.0" }');
    const { output } = check();
    expect(output).toContain(`${YML}: 1.2.3`);
    expect(output).toContain(`${RENDER}: 1.2.3`);
  });

  it('refuses a version Apple does not take', () => {
    write('package.json', '{ "version": "1.2.3-beta.1" }');
    expect(check()).toMatchObject({ status: 1 });
    expect(run('--root', root)).toMatchObject({ status: 1 });
    expect(read(YML)).toContain('MARKETING_VERSION: 1.2.3\n');
  });

  it('takes a dated section in place of "Unreleased"', () => {
    write('CHANGELOG.md', '# Changelog\n\n## 1.2.3 (2027-01-01)\n');
    expect(check()).toMatchObject({ status: 0 });
  });
});

it('writes nothing when a place is missing', () => {
  write('package.json', '{ "version": "2.0.0" }');
  write(RENDER, 'export {};\n');
  expect(run('--root', root)).toMatchObject({ status: 1 });
  expect(read(YML)).toContain('MARKETING_VERSION: 1.2.3\n');
});

it('writes the version to the two copies and leaves everything else alone', () => {
  write('package.json', '{ "version": "2.0.0" }');
  expect(run('--root', root)).toMatchObject({ status: 0 });
  expect(read(YML)).toBe(
    '    A: 1\n    MARKETING_VERSION: 2.0.0\n    CURRENT_PROJECT_VERSION: 7\n',
  );
  expect(read(RENDER)).toBe(
    "const a = 1;\nexport const MD_RENDER_VERSION = '2.0.0';\nconst b = '1.2.3';\n",
  );
  expect(check()).toMatchObject({ status: 0 });
});
