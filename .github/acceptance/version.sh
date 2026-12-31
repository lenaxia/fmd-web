# shellcheck shell=bash
# Version helpers for .github/workflows/acceptance.yml (tested by
# version.test.sh). Source it; plain bash, no dependencies.
#
# A prerelease image is labelled with the full tag version (1.0.0-rc1) but
# reports the package.json version, its CORE version (1.0.0), on /healthz
# (docker/Dockerfile). The checks therefore compare core versions, exactly.

# core_version <tag-or-version> — v1.0.0-rc1 / 1.0.0-rc1 / 1.0.0 → 1.0.0.
# Fails (prints nothing) on anything that is not [v]X.Y.Z[-prerelease].
core_version() {
  [[ $1 =~ ^v?([0-9]+\.[0-9]+\.[0-9]+)(-[0-9A-Za-z.-]+)?$ ]] || return 1
  echo "${BASH_REMATCH[1]}"
}

# healthz_version_ok <tag-or-label> <healthz-version> — /healthz must equal
# the core version of the tag or label exactly (no prefix match).
healthz_version_ok() {
  local core
  core=$(core_version "$1") || { echo "::error::not a version: '$1'"; return 1; }
  [ "$2" = "$core" ] || { echo "::error::/healthz version '$2' != core version $core of $1"; return 1; }
}

# label_version_ok <tag> <image-version-label> — the label is the tag minus
# its `v` (release.yml), or its core version (a local build of the ref).
label_version_ok() {
  local core
  core=$(core_version "$1") || { echo "::error::not a version tag: '$1'"; return 1; }
  [ "$2" = "${1#v}" ] || [ "$2" = "$core" ] || { echo "::error::image version label '$2' != $1"; return 1; }
}
