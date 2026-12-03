#!/usr/bin/env bash
# Local CI gate for fmd-web (GitHub-Action-less; DESIGN.md Phase-0
# toolchain + the full release gate, 0.1.0). Fails fast, in order:
#
#   contract:check -> lint -> typecheck -> test (unit + integration,
#   one offline suite) -> corpus (>=99% seed) -> e2e phase-2 -> e2e
#   phase-3 -> (optional --live smoke).
#
# The corpus step replays the full seed corpus through the live query
# engine, regenerates docs/COMPAT.md and gate-fails when the pass rate
# drops below 99% or any mismatch is undocumented (see
# corpus/scripts/generate-compat.ts --gate).
#
# The two e2e steps run scripts/e2e.sh against the compose stack when a
# docker daemon is available, else the documented process-mode twin
# (same fixtures, mock upstream, app entry, Playwright specs). Phase-2 =
# bootstrap-watch + main scenario; phase-3 adds the download gate
# (enqueue → WS progress → pack → library → cancel/resume → retry).
#
# The nightly LIVE smoke harness (server/tools/smoke) is NOT part of the
# default gate by design — it needs the explicit --live flag here and
# never runs unattended:
#
#   scripts/ci.sh            # the release gate (no external network)
#   scripts/ci.sh --live     # + nightly live smoke (rotating sample)
set -euo pipefail
cd "$(dirname "$0")/.."

LIVE_SMOKE=0
for arg in "$@"; do
  case "$arg" in
    --live) LIVE_SMOKE=1 ;;
    *) echo "unknown arg: $arg (usage: ci.sh [--live])" >&2; exit 2 ;;
  esac
done

echo "==> contract:check (Pascal extractors vs contract.json vs generated bindings)"
npm run contract:check

echo "==> lint"
npm run lint

echo "==> typecheck"
npm run typecheck

echo "==> engine boundary gate (facade-only door; no Lua outside engine; engine-inward deps; domain-shaped facade)"
bash scripts/engine-boundary-gate.sh

echo "==> engine boundary mutation tests (each rule must fire on a planted violation)"
bash scripts/engine-boundary-mutate.sh

echo "==> test (unit + integration — the one offline suite, DESIGN.md §13)"
# --no-file-parallelism: the vitest worker pool ERR_IPC_CHANNEL_CLOSED-
# crashes under environment resource pressure (2-core CI containers;
# the same crash class the release lane documented at 22b4192 — zero
# failing tests at death, pure pool crash, observed 1-in-6 runs of the
# release workflow's gates container). Serial file execution is
# deterministic; plain `npm test` stays available for fast local
# iteration.
npm test -- --no-file-parallelism

echo "==> design-system gate (tokens-only styling; tsk-fuzzy-titanium-folds)"
bash scripts/design-gate.sh

echo "==> no-chapter-number-parsing gate (D1 §5/§7: numbering is the list ordinal, never a title parse)"
bash scripts/no-chapter-number-parsing-gate.sh

echo "==> no-channel-adapters mutation tests (D1 §3: the webhook adapter ban must FIRE on planted adapters)"
bash scripts/no-channel-adapters-mutate.sh

# The release lane's documented Settings-perf-pair exemption
# (RELEASE-NOTES 0.3.2): the two virtualization-scroll smoke specs
# (perf.spec.ts:63 desktop, perf-mobile.spec.ts:68 mobile — "Settings
# site list …") are pre-existing and known-flaky on loaded shared
# machines; a battery may exempt EXACTLY this pair by exporting
# FMD_E2E_GREP_INVERT (the release workflow passes 'Settings site
# list' — unanchored: playwright's grep matches file+title, and that
# phrase hits exactly the two exempt specs). Default: no exemption — every test runs.
SMOKE_GREP_INVERT=()
if [[ -n "${FMD_E2E_GREP_INVERT:-}" ]]; then
  SMOKE_GREP_INVERT=(--grep-invert "${FMD_E2E_GREP_INVERT}")
fi

echo "==> web e2e: smoke + keyboard-nav + virtualization perf (vite dev server, mock API)"
npm run e2e -w @fmd/web -- "${SMOKE_GREP_INVERT[@]}"

echo "==> web e2e: visual regression (per-page x per-theme fixtures, zero threshold)"
npm run e2e:visual -w @fmd/web

echo "==> corpus (full seed replay vs FPC oracle; >=99% + zero undocumented mismatches)"
npm run corpus

# The committed artifacts must already reflect the fresh replay
# (generation is byte-stable); a diff means a committed artifact went
# stale. docs/COMPAT.md: the human-readable tracker. docs/corpus-report.json:
# the machine report (per-module/per-expression pass rates) — the same
# bytes corpus-live.test.ts golden-pins.
if ! git diff --exit-code -- docs/COMPAT.md docs/corpus-report.json; then
  echo "corpus gate FAILED: docs/COMPAT.md / docs/corpus-report.json are stale (regenerated content differs from the committed artifacts)"
  exit 1
fi

echo "==> e2e phase-2 (bootstrap-watch + main: compose stack, or the process twin without docker)"
bash scripts/e2e.sh

echo "==> e2e phase-3 (download gate: enqueue → WS progress → pack → library → cancel/resume → retry)"
bash scripts/e2e.sh --phase3

if [[ "$LIVE_SMOKE" == "1" ]]; then
  echo "==> live defaults check (--live: HEAD-verify curated default catalogs against real FMD2-DB)"
  npm run test:live
  echo "==> live smoke (--live: rotating nightly sample; external network — never in unattended CI)"
  npx tsx server/tools/smoke/run.ts --live
fi

echo "==> CI gate passed"
