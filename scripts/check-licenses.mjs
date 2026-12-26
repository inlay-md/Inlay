#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
// License policy check (ADR-0015):
//  - GPL/AGPL/LGPL-family licenses fail anywhere in the npm tree (dev tools included).
//  - Shipped code (prod npm deps, Swift packages, bundled fonts) must be on the allowlist
//    or covered by an approved exception in scripts/license-policy.json.
//  - It fails when it could not look: no list, an empty list, a Swift package that is not resolved.
// `--swift-resolved` is for a place where Xcode has resolved the Swift packages (the macOS job).
import { npmPackages, readJson, repoRoot } from './lib/deps.mjs';
import { deniedIds, isAllowed, isDenied } from './lib/spdx.mjs';
import { checkSwiftPackages } from './lib/swift.mjs';

const policy = readJson('scripts/license-policy.json');
const fonts = readJson('scripts/bundled-fonts.json').fonts;

const errors = [];
const notes = [];
const pending = [];

const { all, shipped, swift } = (() => {
  try {
    return {
      all: npmPackages({ prod: false }),
      shipped: npmPackages({ prod: true }),
      swift: checkSwiftPackages({
        root: repoRoot,
        policy,
        inventory: readJson('scripts/swift-packages.json').packages,
        resolved: process.argv.includes('--swift-resolved'),
      }),
    };
  } catch (error) {
    console.error(`License check failed: ${error.message}`);
    process.exit(1);
  }
})();

function exceptionFor(name, license, scope) {
  return policy.exceptions.find(
    (e) =>
      (e.scope === scope || e.scope === 'any') &&
      e.license.toLowerCase() === String(license).toLowerCase() &&
      (!e.name || e.name === name),
  );
}

function noteException(name, license, exception) {
  if (exception.status === 'pending') {
    pending.push(`PENDING ${name}: ${license} — awaiting the product owner (${exception.reason})`);
  } else {
    notes.push(`except  ${name}: ${license} (approved exception)`);
  }
}

// 1. Deny-list over the whole tree.
for (const p of all) {
  if (isDenied(p.license)) errors.push(`DENIED  ${p.name}@${p.versions.join(',')}: ${p.license}`);
  else if (deniedIds(p.license).length)
    notes.push(`dual    ${p.name}: ${p.license} (taken under the non-GPL alternative)`);
}

// 2. Allowlist over shipped npm deps.
for (const p of shipped) {
  if (isAllowed(p.license, policy.allowlist)) continue;
  const exception = exceptionFor(p.name, p.license, 'shipped');
  if (exception) {
    noteException(p.name, p.license, exception);
    continue;
  }
  errors.push(
    `SHIPPED ${p.name}@${p.versions.join(',')}: ${p.license} is not on the allowlist; ask the product owner`,
  );
}

// 3. Swift packages, declared and resolved.
errors.push(...swift.errors);
notes.push(...swift.notes);

// 4. Fonts.
for (const f of fonts) {
  if (isAllowed(f.license, policy.allowlist) || exceptionFor(f.name, f.license, 'fonts')) continue;
  errors.push(`FONT    ${f.name}: ${f.license} is not allowed for bundled fonts`);
}

for (const n of notes) console.log(`note    ${n}`);
if (pending.length) {
  console.log(
    `\n${pending.length} license exception(s) are PENDING the product owner's decision (scripts/license-policy.json):`,
  );
  for (const p of pending) console.log(`  ${p}`);
  console.log('');
}
if (errors.length) {
  console.error(`\nLicense check failed (${errors.length}):`);
  for (const e of errors) console.error(`  ${e}`);
  process.exit(1);
}
console.log(
  `License check passed: ${all.length} npm packages scanned, ${shipped.length} shipped, ${swift.count} Swift packages, ${fonts.length} fonts.`,
);
