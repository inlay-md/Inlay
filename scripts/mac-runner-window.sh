#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# For the self-hosted Mac only (ci.yml and mac-runner.yml): fails when the runner's own login session
# is not on the screen or is locked. macOS then slows hidden windows down, and a result, green or red,
# would prove nothing. The log is public and the machine is a person's, so it does not say which.
set -uo pipefail
usable="$(/usr/bin/osascript -l JavaScript -e '
  ObjC.import("CoreGraphics");
  const s = ObjC.deepUnwrap(ObjC.castRefToObject($.CGSessionCopyCurrentDictionary())) || {};
  s.kCGSSessionOnConsoleKey && !s.CGSSessionScreenIsLocked ? "yes" : "no"' 2>/dev/null)"
if [[ "$usable" != yes ]]; then
  echo "::error::this runner cannot run window tests now; see docs/TESTING.md section 9"
  exit 1
fi
echo "window tests are possible"
