#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// Writes the generated fixtures (ADR-0075), before a build and by hand:
//   node fixtures/scripts/embedded.ts            the files that are missing or outdated
//   node fixtures/scripts/embedded.ts --check    and none of them is committed (`pnpm check`)
//   node fixtures/scripts/embedded.ts --update   and their size and SHA-256 into the manifest
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { embeddedDocument, embeddedFiles } from '../src/embedded.ts';
import { ensureGenerated, fingerprint, type Expected } from '../src/generated.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const path = join(root, 'manifest.json');

if (process.argv.includes('--update')) {
  // In the text, which keeps one entry on a line.
  let text = readFileSync(path, 'utf8');
  for (const file of embeddedFiles) {
    const { bytes, sha256 } = fingerprint(new TextEncoder().encode(embeddedDocument(file)));
    const entry = new RegExp(`("file": "${file}".*"bytes": )\\d+(, "sha256": ")[0-9a-f]*(")`);
    if (!entry.test(text)) throw new Error(`fixtures/manifest.json has no entry for ${file}`);
    text = text.replace(entry, (_, a, b, c) => a + bytes + b + sha256 + c);
  }
  writeFileSync(path, text);
}
const manifest = JSON.parse(readFileSync(path, 'utf8')) as { fixtures: Expected[] };
ensureGenerated(join(root, 'md'), manifest.fixtures);
if (process.argv.includes('--check')) {
  const files = embeddedFiles.map((file) => `md/${file}`);
  const committed = execFileSync('git', ['ls-files', '--', ...files], { cwd: root, encoding: 'utf8' });
  if (committed) throw new Error(`These fixtures are generated and must not be committed:\n${committed}`);
}
console.log(`${embeddedFiles.length} generated fixtures are up to date.`);
