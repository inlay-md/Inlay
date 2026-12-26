// SPDX-License-Identifier: Apache-2.0
/** Swift packages are pinned where Xcode resolves them, which is on a Mac only (T4). */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkSwiftPackages, declaredSwiftPackages, swiftPins } from './swift.mjs';

let root = '';
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'inlay-swift-'));
  write('apps/macos/project.yml', 'packages:\n  InlayCore:\n    path: InlayCore\n');
  write('apps/macos/InlayCore/Package.swift', 'let package = Package(name: "InlayCore")\n');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function write(path, text) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}
const SPARKLE = 'https://github.com/sparkle-project/Sparkle';
const declare = () =>
  write(
    'apps/macos/project.yml',
    `packages:\n  InlayCore:\n    path: InlayCore\n  Sparkle:\n    url: ${SPARKLE}\n    from: 2.9.0\n`,
  );
const RESOLVED =
  'apps/macos/Inlay.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved';
const resolve = (...identities) =>
  write(
    RESOLVED,
    JSON.stringify({
      version: 3,
      pins: identities.map((identity) => ({
        identity,
        location: `https://example.com/${identity}`,
        state: { version: '1.0.0' },
      })),
    }),
  );
const policy = { allowlist: ['MIT'], exceptions: [] };
const inventory = [{ identity: 'sparkle', license: 'MIT' }];
const check = (options) => checkSwiftPackages({ root, policy, inventory, ...options });

describe('Swift packages in the licence check', () => {
  it('finds what the project and the package declare', () => {
    expect(declaredSwiftPackages(root)).toEqual([]);
    declare();
    write(
      'apps/macos/InlayCore/Package.swift',
      'dependencies: [\n  .package(url: "https://example.com/Some/Thing.git", from: "1.0.0"),\n  .package(path: "../Local"),\n]\n',
    );
    expect(declaredSwiftPackages(root)).toEqual(['sparkle', 'thing']);
  });

  it('passes without any, resolved or not', () => {
    expect(check({ resolved: true }).errors).toEqual([]);
    expect(check({ resolved: false }).errors).toEqual([]);
  });

  it('passes what is listed and allowed', () => {
    declare();
    resolve('sparkle');
    expect(swiftPins(root).map((pin) => pin.identity)).toEqual(['sparkle']);
    expect(check({ resolved: true })).toMatchObject({ errors: [], count: 1 });
  });

  it('fails on a package that came with another one and is not listed', () => {
    declare();
    resolve('sparkle', 'hidden');
    expect(check({ resolved: true }).errors.join()).toMatch(/hidden .*not listed/);
  });

  it('fails on a licence that is not allowed', () => {
    declare();
    resolve('sparkle');
    const listed = [{ identity: 'Sparkle', license: 'GPL-3.0-only' }];
    expect(check({ resolved: true, inventory: listed }).errors.join()).toContain('GPL-3.0-only');
  });

  it('where packages are resolved, fails when a declared one is not', () => {
    declare();
    expect(check({ resolved: true }).errors.join()).toMatch(/sparkle .*not resolved/);
  });

  it('elsewhere it says so and still wants the declared one listed', () => {
    declare();
    const { errors, notes } = check({ resolved: false });
    expect(errors).toEqual([]);
    expect(notes.join()).toMatch(/sparkle .*macOS/);
    expect(check({ resolved: false, inventory: [] }).errors.join()).toMatch(/sparkle .*not listed/);
  });

  it('fails when the list of resolved packages cannot be read', () => {
    write(RESOLVED, '{');
    expect(() => check({ resolved: true })).toThrow(/Package\.resolved/);
  });
});
