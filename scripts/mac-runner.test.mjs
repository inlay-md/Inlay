// SPDX-License-Identifier: Apache-2.0
// The scripts of the self-hosted Mac that decide something. They use macOS tools, so Linux skips them.
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const script = (name) => fileURLToPath(new URL(name, import.meta.url));

describe.skipIf(process.platform !== 'darwin')('mac-runner-window.sh', () => {
  const { uid } = userInfo();
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mac-runner-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** Runs the script with stand-ins for the two commands that ask the system. */
  function check(sessions, manager = 'Aqua') {
    const bin = join(dir, 'bin');
    const tools = join(dir, 'tools');
    for (const path of [bin, tools]) mkdirSync(path);
    const entries = sessions.map(
      (s) =>
        `<dict><key>kCGSSessionUserIDKey</key><integer>${s.uid}</integer><key>kCGSSessionOnConsoleKey</key><${s.shown}/>${s.locked ? '<key>CGSSessionScreenIsLocked</key><true/>' : ''}</dict>`,
    );
    writeFileSync(
      join(dir, 'root.plist'),
      `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>IOConsoleUsers</key><array>${entries.join('')}</array></dict></plist>`,
    );
    writeFileSync(join(bin, 'ioreg'), `#!/bin/sh\ncat "${dir}/root.plist"\n`);
    writeFileSync(join(bin, 'launchctl'), `#!/bin/sh\necho ${manager}\n`);
    for (const name of ['ioreg', 'launchctl']) chmodSync(join(bin, name), 0o755);
    const { status, stdout, stderr } = spawnSync('/bin/bash', [script('mac-runner-window.sh')], {
      encoding: 'utf8',
      env: { PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`, RUNNER_TOOL_CACHE: tools },
    });
    const file = join(tools, 'window-check.txt');
    return {
      status,
      log: stdout + stderr,
      reason: readFileSync(file, 'utf8')
        .trim()
        .replace(/^.*window tests: /, ''),
      mode: statSync(file).mode & 0o777,
    };
  }

  it('passes when the user is on the screen and it is not locked', () => {
    const other = { uid: uid + 1, shown: false };
    expect(check([other, { uid, shown: true }])).toMatchObject({ status: 0, reason: 'possible' });
  });

  it('refuses a locked screen and another account in front, and the log does not say which', () => {
    const locked = check([{ uid, shown: true, locked: true }]);
    rmSync(dir, { recursive: true });
    mkdirSync(dir);
    const away = check([
      { uid, shown: false },
      { uid: uid + 1, shown: true },
    ]);
    expect(locked).toMatchObject({ status: 1, reason: 'the screen is locked', mode: 0o600 });
    expect(away).toMatchObject({ status: 1, reason: expect.stringContaining('another account') });
    expect(locked.log).toContain('::error::this runner cannot run window tests now');
    expect(away.log).toBe(locked.log);
  });

  it('refuses a runner that was not started from a desktop session', () => {
    const service = check([{ uid, shown: true }], 'System');
    expect(service).toMatchObject({ status: 1, reason: expect.stringContaining('system service') });
  });

  it('refuses when nobody is signed in', () => {
    expect(check([]).status).toBe(1);
  });
});

describe.skipIf(process.platform !== 'darwin')('public-log.sh', () => {
  it('takes out what names the Mac or the account, and leaves the rest', () => {
    const lines = [
      'error: /Users/somebody/work/a.swift:3: no',
      'open /private/var/folders/ab/c_1234xyz/T/doc.md and "/var/folders/ab/c_1234xyz/T"',
      '{ platform:macOS, id:00008103-000A1B2C3D4E5F60, name:My Mac }',
      "-destination 'platform=macOS,id=00008103-000A1B2C3D4E5F60'",
      '3   libsystem_kernel.dylib   0x000000018e7d4960 open + 64',
      '    export USER=somebody',
      '    export PATH\\=/somewhere',
      '      export const kept = 1;',
      "Test Case '-[InlayTests.A testB]' passed (0.1 seconds).",
    ];
    const out = execFileSync(script('public-log.sh'), {
      input: `${lines.join('\n')}\n`,
      encoding: 'utf8',
      env: { ...process.env, HOME: '/Users/somebody' },
    });
    expect(out.trimEnd().split('\n')).toEqual([
      'error: ~/work/a.swift:3: no',
      'open (tmp)/T/doc.md and "(tmp)/T"',
      '{ platform:macOS, id:(removed), name:My Mac }',
      "-destination 'platform=macOS,id=(removed)'",
      '3   libsystem_kernel.dylib   0x(removed) open + 64',
      '      export const kept = 1;',
      "Test Case '-[InlayTests.A testB]' passed (0.1 seconds).",
    ]);
  });

  it('goes on after a byte that is not UTF-8', () => {
    const input = Buffer.from([0x61, 0xff, 0x0a, 0x62, 0x0a]);
    const env = { ...process.env, LC_ALL: 'en_US.UTF-8' };
    expect(execFileSync(script('public-log.sh'), { input, env })).toEqual(input);
  });
});
