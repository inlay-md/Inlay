// SPDX-License-Identifier: Apache-2.0
/**
 * The Swift packages of the app: what the project declares, and what Xcode resolved from it,
 * packages of packages included. Resolving needs a Mac, so only the macOS job sees the second.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isAllowed } from './spdx.mjs';

const PROJECT = 'apps/macos/project.yml';
const MANIFEST = 'apps/macos/InlayCore/Package.swift';
const RESOLVED = [
  'apps/macos/InlayCore/Package.resolved',
  'apps/macos/Inlay.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved',
];

/** The name SwiftPM pins a package under: the last part of its address. */
const identityOf = (address) =>
  address
    .replace(/\/+$/, '')
    .split('/')
    .pop()
    .replace(/\.git$/, '')
    .toLowerCase();

/** Identities of the packages that XcodeGen's project and the package manifest ask for by address. */
export function declaredSwiftPackages(root) {
  const found = new Set();
  const collect = (path, expression) => {
    for (const [, address] of readFileSync(join(root, path), 'utf8').matchAll(expression))
      found.add(identityOf(address));
  };
  collect(PROJECT, /^\s+(?:url|github):\s*["']?([^\s"'#]+)/gm);
  collect(MANIFEST, /\.package\([^)]*?\burl:\s*"([^"]+)"/g);
  return [...found].sort();
}

/** The packages pinned by any Package.resolved, by identity. */
export function swiftPins(root) {
  const pins = new Map();
  for (const path of RESOLVED) {
    const file = join(root, path);
    if (!existsSync(file)) continue;
    let json;
    try {
      json = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      throw new Error(`${path} cannot be read: ${error.message}`);
    }
    for (const pin of json.pins ?? json.object?.pins ?? []) {
      const identity = pin.identity ?? pin.package?.toLowerCase();
      pins.set(identity, {
        identity,
        url: pin.location ?? pin.repositoryURL,
        version: pin.state?.version ?? pin.state?.revision,
      });
    }
  }
  return [...pins.values()].sort((a, b) => a.identity.localeCompare(b.identity));
}

/**
 * Every package, declared or resolved, has to be listed in scripts/swift-packages.json with a
 * licence shipped code may have. With `resolved` each declared one has to be resolved as well:
 * without that, what they bring along was not looked at.
 */
export function checkSwiftPackages({ root, policy, inventory, resolved }) {
  const errors = [];
  const notes = [];
  const listed = new Map(inventory.map((entry) => [entry.identity.toLowerCase(), entry]));
  const pins = new Map(swiftPins(root).map((pin) => [pin.identity.toLowerCase(), pin]));
  const declared = declaredSwiftPackages(root);
  for (const name of declared) {
    if (pins.has(name)) continue;
    if (resolved) errors.push(`SWIFT   ${name} is declared but not resolved`);
    else
      notes.push(`swift   ${name} is not resolved here; the macOS job checks what it brings along`);
  }
  for (const name of new Set([...declared, ...pins.keys()])) {
    const entry = listed.get(name);
    const url = pins.get(name)?.url;
    if (!entry)
      errors.push(
        `SWIFT   ${name}${url ? ` (${url})` : ''} is not listed in scripts/swift-packages.json`,
      );
    else if (
      !isAllowed(entry.license, policy.allowlist) &&
      !policy.exceptions.some(
        (one) =>
          (one.scope === 'shipped' || one.scope === 'any') &&
          one.license.toLowerCase() === entry.license.toLowerCase() &&
          (!one.name || one.name === name),
      )
    )
      errors.push(`SWIFT   ${name}: ${entry.license} is not on the allowlist`);
  }
  return { errors, notes, count: pins.size };
}
