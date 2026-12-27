#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# For the self-hosted Mac only (ci.yml and mac-runner.yml): it keeps its state between jobs. Stops the
# preview servers of this checkout and every program that runs from it or from the job's Playwright
# browsers, and takes the test build out of the system's list of apps. The machine's owner uses it
# too, so a server of theirs on a preview port is not stopped: with `before` it is an error.
set -uo pipefail
if [[ "${GITHUB_ACTIONS:-}" != true || -z "${GITHUB_WORKSPACE:-}" ]]; then
  echo "mac-runner-clean: only for the Mac runner's job" >&2
  exit 1
fi
cd "$GITHUB_WORKSPACE" || exit 1

listeners() { lsof -nP -t -a -u "$(id -u)" -iTCP:4173 -iTCP:4174 -sTCP:LISTEN 2>/dev/null; }

leftovers() {
  local pid
  # xcodebuild's command line does not name the checkout, and it starts the app again when that is stopped.
  for pid in $(listeners) $(pgrep -x -u "$(id -u)" xcodebuild); do
    case "$(lsof -a -p "$pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p')/" in "$GITHUB_WORKSPACE"/*) echo "$pid" ;; esac
  done
  # The paths go through the environment: as arguments they would make awk find itself.
  ps -axo pid=,uid=,command= | OWNER="$(id -u)" awk '
    $2 == ENVIRON["OWNER"] && (index($0, ENVIRON["GITHUB_WORKSPACE"] "/") ||
      (ENVIRON["PLAYWRIGHT_BROWSERS_PATH"] != "" && index($0, ENVIRON["PLAYWRIGHT_BROWSERS_PATH"] "/"))) { print $1 }'
}

app="$GITHUB_WORKSPACE/apps/macos/DerivedData/Build/Products/Debug/Inlay.app"
# First, or the system may start the extension again below. Also when the checkout has already deleted it: the system can still list it.
pluginkit -r "$app/Contents/PlugIns/InlayQuickLook.appex" >/dev/null 2>&1
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -u "$app" >/dev/null 2>&1

# Until nothing is left, for about half a minute at most: what is stopped may have started something just before.
for round in {1..15}; do
  pids="$(leftovers | sort -un)"
  [[ -z "$pids" ]] && break
  signal=KILL
  (( round < 3 )) && signal=TERM
  for pid in $pids; do
    echo "stopping ($signal): $pid $(basename "$(ps -o comm= -p "$pid" 2>/dev/null)" 2>/dev/null)"
    kill "-$signal" "$pid" 2>/dev/null
  done
  sleep 2
done

left="$(leftovers | sort -un)"
if [[ -n "$left" ]]; then
  echo "::error::still running after the clean-up: $(echo $left)"
  exit 1
fi
if [[ "${1:-}" == before && -n "$(listeners)" ]]; then
  echo "::error::port 4173 or 4174 is in use by a program that is not this job's; stop it and run the job again"
  exit 1
fi
echo "nothing of this job left running"
