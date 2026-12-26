#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// The version of the root `package.json` is the only one (ADR-0047). This writes it to the places
// that need a copy; with `--check` it only compares and fails when one differs.
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { repoRoot } from './lib/deps.mjs';

const { values } = parseArgs({
  options: { check: { type: 'boolean' }, root: { type: 'string' } },
});
const root = resolve(values.root ?? repoRoot); // another one only in tests
const read = (file) => readFileSync(join(root, file), 'utf8');

/** Each expression has the text before the version, the version and the text after it as groups. */
const COPIES = [
  ['apps/macos/project.yml', /^( +MARKETING_VERSION: )(.*?)( *)$/gm],
  ['packages/md-render/src/index.ts', /^(export const MD_RENDER_VERSION = ')(.*?)(';)$/gm],
];

const problems = [];
const { version } = JSON.parse(read('package.json'));
// Apple takes three numbers and nothing else; a beta is 0.9.x.
if (!/^\d+\.\d+\.\d+$/.test(version)) problems.push(`package.json: "${version}" is not x.y.z`);

const outdated = [];
for (const [file, place] of COPIES) {
  const text = read(file);
  const found = [...text.matchAll(place)];
  // A place that moved must not pass as one that agrees.
  if (found.length !== 1) problems.push(`${file}: ${found.length} places for the version, not one`);
  else if (found[0][2] !== version) outdated.push({ file, was: found[0][2], text, place });
}
if (values.check) {
  for (const { file, was } of outdated) {
    problems.push(`${file}: ${was}, but package.json says ${version}`);
  }
}

// What changed has to go somewhere: a section for this version, or the one for what comes next.
const sections = [...read('CHANGELOG.md').matchAll(/^## (\S+)/gm)].map((match) => match[1]);
if (!sections.includes('Unreleased') && !sections.includes(version)) {
  problems.push(`CHANGELOG.md: no section "Unreleased" or "${version}"`);
}

if (problems.length) {
  console.error(`The version is not the same everywhere:\n  ${problems.join('\n  ')}`);
  console.error('Set it in package.json, then run `pnpm version:write`.');
  process.exit(1);
}
for (const { file, was, text, place } of outdated) {
  writeFileSync(join(root, file), text.replace(place, `$1${version}$3`));
  console.log(`${file}: ${was} → ${version}`);
}
console.log(`Version ${version} everywhere.`);
