#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# For the self-hosted Mac only (ci.yml and mac-runner.yml): fails when the runner's own login session
# is not on the screen or is locked. macOS then slows hidden windows down, and a result, green or red,
# would prove nothing. The log is public and the machine is a person's, so it does not say which of the
# two it is; the reason is in window-check.txt in the runner's tool folder, for its user only. That
# there is no session at all, or no answer, is about the set-up and is said.
set -uo pipefail
# Not CGSessionCopyCurrentDictionary: GitHub's service for the runner starts it with `SessionCreate`, in a
# security session of its own, and there that call finds nothing although the user is on the screen.
state() {
  [[ "$(launchctl managername 2>/dev/null)" == Aqua ]] || { echo none; return; }
  local sessions
  sessions="$(ioreg -a -n Root -d1 2>/dev/null | plutil -extract IOConsoleUsers json -o - - 2>/dev/null)" || return
  /usr/bin/osascript -l JavaScript - "$sessions" "$(id -u)" 2>/dev/null <<'JS'
function run([sessions, uid]) {
  const own = JSON.parse(sessions).filter((s) => s.kCGSSessionUserIDKey === Number(uid));
  const shown = own.find((s) => s.kCGSSessionOnConsoleKey);
  return !shown ? "away" : shown.CGSSessionScreenIsLocked ? "locked" : "yes";
}
JS
}
answer="$(state)"
if [[ -d "${RUNNER_TOOL_CACHE:-}" ]]; then
  case "$answer" in
    yes) reason="possible" ;;
    away) reason="another account is on the screen, or the login window" ;;
    locked) reason="the screen is locked" ;;
    none) reason="the runner was not started from a desktop session (a system service, or SSH)" ;;
    *) reason="the question got no answer" ;;
  esac
  file="$RUNNER_TOOL_CACHE/window-check.txt"
  rm -f "$file" 2>/dev/null
  (umask 077; echo "$(date '+%Y-%m-%d %H:%M:%S') window tests: $reason" > "$file") 2>/dev/null || true
fi
see="see docs/TESTING.md section 9"
case "$answer" in
  yes) echo "window tests are possible" ;;
  away | locked) echo "::error::this runner cannot run window tests now; $see"; exit 1 ;;
  none) echo "::error::the runner does not work in a login session; $see"; exit 1 ;;
  *) echo "::error::the question whether window tests are possible got no answer; $see"; exit 1 ;;
esac
