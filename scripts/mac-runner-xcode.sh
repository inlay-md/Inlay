#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# For the self-hosted Mac only (ci.yml and mac-runner.yml): chooses the Xcode for the rest of the job
# and checks that XcodeGen is there. Without sudo the selected Xcode cannot be changed, only
# overruled through DEVELOPER_DIR. Installs XcodeGen with Homebrew only when called with
# `install-xcodegen`. Never installs Xcode.
set -euo pipefail
fail() { echo "::error::$1"; exit 1; }
[[ "${GITHUB_ACTIONS:-}" == true ]] || fail "mac-runner-xcode: only for a GitHub Actions job"

wanted=26.3
unset DEVELOPER_DIR
seen="" chosen="" chosen_version=""
for dir in "$(xcode-select -p 2>/dev/null || true)" /Applications/Xcode*.app; do
  case "$dir" in "") continue ;; *.app) dir="$dir/Contents/Developer" ;; esac
  [[ -x "$dir/usr/bin/xcodebuild" ]] || continue
  version="$(DEVELOPER_DIR="$dir" xcodebuild -version 2>/dev/null | awk 'NR == 1 { print $2 }' || true)"
  seen="$seen $dir (${version:-does not start})"
  [[ -n "$version" && "$(printf '%s\n' "$version" "$wanted" | sort -V | head -n 1)" == "$wanted" ]] || continue
  if [[ -z "$chosen" || "$version" == "$wanted" || "$version" == "$wanted".* ]]; then chosen="$dir" chosen_version="$version"; fi
  [[ "$version" == "$wanted" || "$version" == "$wanted".* ]] && break
done
[[ -n "$seen" ]] || fail "Xcode is missing on the Mac runner: install Xcode $wanted in /Applications"
[[ -n "$chosen" ]] || fail "no Xcode $wanted or later that starts on the Mac runner; found:$seen. One that does not start may need its licence accepted"
export DEVELOPER_DIR="$chosen"
echo "DEVELOPER_DIR=$chosen" >> "$GITHUB_ENV"
echo "found:$seen"
xcodebuild -version
case "$chosen_version" in
  "$wanted" | "$wanted".*) ;;
  *) echo "::warning::the Mac runner has Xcode $chosen_version, not $wanted: code that needs the newer Xcode is not caught here" ;;
esac
xcodebuild -checkFirstLaunchStatus || fail "Xcode is not set up on the Mac runner: open it once and let it install its components"

if ! command -v xcodegen >/dev/null; then
  [[ "${1:-}" == install-xcodegen ]] || fail "XcodeGen is missing on the Mac runner; an administrator installs it there"
  command -v brew >/dev/null || fail "XcodeGen is missing on the Mac runner, and so is Homebrew to install it"
  brew install xcodegen || fail "XcodeGen is missing on the Mac runner and Homebrew could not install it: an administrator installs it there"
fi
echo "xcodegen: $(xcodegen --version)"
