#!/usr/bin/env bash
# Self-test of version.sh: bash .github/acceptance/version.test.sh
set -u
. "$(dirname "$0")/version.sh"

fails=0
expect() { # expect PASS|FAIL <fn> <args…>
  local want=$1 got; shift
  if "$@" >/dev/null 2>&1; then got=PASS; else got=FAIL; fi
  if [ "$got" = "$want" ]; then echo "ok   $got $*"; else echo "BAD  $got (want $want) $*"; fails=$((fails + 1)); fi
}

expect PASS healthz_version_ok v1.0.0-rc1 1.0.0
expect PASS healthz_version_ok v1.0.0 1.0.0
expect FAIL healthz_version_ok v1.0.0-rc1 0.7.0
expect FAIL healthz_version_ok v1.0.1 1.0.0
# strict: no prefix match, no prerelease on /healthz, no garbage
expect PASS healthz_version_ok 1.0.0-rc1 1.0.0
expect FAIL healthz_version_ok v1.0.0-rc1 1.0.0-rc1
expect FAIL healthz_version_ok v1.0.0 1.0
expect FAIL healthz_version_ok v1.0.0 1.0.00
expect FAIL healthz_version_ok v1.0.0 ""
expect FAIL healthz_version_ok build 1.0.0

expect PASS label_version_ok v1.0.0-rc1 1.0.0-rc1
expect PASS label_version_ok v1.0.0-rc1 1.0.0
expect PASS label_version_ok v1.0.0 1.0.0
expect FAIL label_version_ok v1.0.0-rc1 1.0.0-rc2
expect FAIL label_version_ok v1.0.1 1.0.0

[ "$(core_version v1.0.0-rc1)" = 1.0.0 ] || { echo "BAD  core_version v1.0.0-rc1"; fails=$((fails + 1)); }

[ "$fails" = 0 ] || { echo "$fails version check(s) wrong"; exit 1; }
echo "all version checks behave"
