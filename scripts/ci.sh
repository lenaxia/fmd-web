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
#   scripts/ci.sh --keep-going
#
# --keep-going (pull-request CI, .github/workflows/ci.yml): the SAME
# gates in the same order, but a failing gate no longer stops the run —
# every gate runs, a PASS/FAIL table is printed (and appended to
# $GITHUB_STEP_SUMMARY when set), and the exit status is 1 if ANY gate
# failed. A PR therefore shows the full picture even when an early gate
# (e.g. the zero-threshold visual gate) is red. The default stays
# fail-fast: the release workflow gates exactly as before.
set -euo pipefail
cd "$(dirname "$0")/.."

LIVE_SMOKE=0
KEEP_GOING=0
for arg in "$@"; do
  case "$arg" in
    --live) LIVE_SMOKE=1 ;;
    --keep-going) KEEP_GOING=1 ;;
    *) echo "unknown arg: $arg (usage: ci.sh [--live] [--keep-going])" >&2; exit 2 ;;
  esac
done

GATE_RESULTS=()
GATES_FAILED=0

# gate "<label>" <command...> — announce, then run one gate. Fail-fast
# mode runs the command directly under `set -e` (a failure ends the
# script with the command's status). --keep-going runs it in a `set -e`
# subshell OUTSIDE any condition context (inside `if` bash would
# silently disable errexit for multi-step gates), records the result
# and carries on.
gate() {
  local label="$1"
  shift
  echo "==> $label"
  if [[ "$KEEP_GOING" == "0" ]]; then
    "$@"
    return
  fi
  local rc=0
  set +e
  (set -e; "$@")
  rc=$?
  set -e
  if [[ "$rc" == "0" ]]; then
    GATE_RESULTS+=("PASS  $label")
  else
    GATE_RESULTS+=("FAIL  $label (exit $rc)")
    GATES_FAILED=$((GATES_FAILED + 1))
    echo "==> gate FAILED (exit $rc), continuing (--keep-going): $label"
  fi
}

gate "contract:check (Pascal extractors vs contract.json vs generated bindings)" \
  npm run contract:check

gate "lint" npm run lint

# Operator dry run P2-2: no high/critical advisory in the PRODUCTION
# dependency tree (every site page goes through linkedom → htmlparser2;
# package.json `overrides` pin the patched chain). Dev-only advisories
# do not ship in the image and are out of this gate.
gate "npm audit (production deps, --audit-level=high)" \
  npm audit --omit=dev --audit-level=high

gate "typecheck" npm run typecheck

gate "engine boundary gate (facade-only door; no Lua outside engine; engine-inward deps; domain-shaped facade)" \
  bash scripts/engine-boundary-gate.sh

gate "engine boundary mutation tests (each rule must fire on a planted violation)" \
  bash scripts/engine-boundary-mutate.sh

# --no-file-parallelism: the vitest worker pool ERR_IPC_CHANNEL_CLOSED-
# crashes under environment resource pressure (2-core CI containers;
# the same crash class the release lane documented at 22b4192 — zero
# failing tests at death, pure pool crash, observed 1-in-6 runs of the
# release workflow's gates container). Serial file execution is
# deterministic; plain `npm test` stays available for fast local
# iteration.
# NAMED (story 19, 2026-12-28): PR #2's run 52203198966 hit the crash
# and the log names it: `Check failed: jit_page.has_value()` (a V8
# CHECK abort, not an OOM), then ERR_IPC_CHANNEL_CLOSED. That matches
# upstream nodejs/node#67556 (open): Node 24 on linux-x64, only in
# processes that load Emscripten wasm (here: wasmoon, the Lua engine),
# about 1 in 100–300 runs, never on arm64. The re-run of the same commit
# was green. A V8 CHECK abort skips --report-on-fatalerror, so no node
# report is written for it. Not retried: a crash in the runtime stays
# visible (docs/runbook.md "Known CI flake").
# MITIGATED (story 40, 2026-12-28): 5 of 73 gates jobs that day hit it,
# all in module-cookies.e2e. Both native signatures (jit_page and abseil
# "Mutex corrupt") and all three stack paths enter through
# Runtime_TierUpWasmToJSWrapper → WasmEngine::FreeDeadCodeLocked.
# vitest.config.ts now starts every fork with
# --wasm-wrapper-tiering-budget=2147483647 (amd64 CI repro: 0/600
# crashes vs 8/600, Fisher one-sided p ≈ 0.0038). The server sets the
# same flag (server/src/runtime/v8-flags.ts). There is still no retry.
# Earlier notes (tsk-daring-hurdle-kicks, 2026-12-27): the CI run
# that crashed (47009455584) has its logs + artifacts behind auth (403
# anonymously; no token in the dev sandbox), and the crash does not
# reproduce locally — 3/3 consecutive full PARALLEL runs green on a
# 4-CPU / 16 GiB cgroup at load 6-11, peak RSS of the whole vitest tree
# 2.1 GiB, largest single fork 673 MiB (docs/evidence-daring-hurdle-
# kicks.md). Memory exhaustion of a 16 GiB runner is therefore not a
# plausible cause, and the observed "V8 fatal" signature needs the
# dying fork's own report to name. So the NEXT occurrence is made
# self-diagnosing: every node process of this leg (vitest, its forks,
# test-spawned children) writes a Node diagnostic report (JS + native
# stack, heap spaces, resource usage, the failing file's module graph)
# on a V8 fatal error into web/test-results/node-reports, which the
# release workflow's failure-artifacts step already uploads. Serial
# stays until a report names the cause.
offline_suite() {
  mkdir -p web/test-results/node-reports
  NODE_OPTIONS="${NODE_OPTIONS:+${NODE_OPTIONS} }--report-on-fatalerror --report-directory=$(pwd)/web/test-results/node-reports" \
    npm test -- --no-file-parallelism
}
gate "test (unit + integration — the one offline suite, DESIGN.md §13)" offline_suite

gate "design-system gate (tokens-only styling; tsk-fuzzy-titanium-folds)" \
  bash scripts/design-gate.sh

gate "no-chapter-number-parsing gate (D1 §5/§7: numbering is the list ordinal, never a title parse)" \
  bash scripts/no-chapter-number-parsing-gate.sh

gate "no-channel-adapters mutation tests (D1 §3: the webhook adapter ban must FIRE on planted adapters)" \
  bash scripts/no-channel-adapters-mutate.sh

# No exemptions: every smoke spec gates. The former FMD_E2E_GREP_INVERT
# knob (the release workflow skipped the 'Settings site list' perf pair
# as "known-flaky on loaded runners") is gone — the pair's frame-time
# budget was replaced by settle-then-count DOM assertions
# (web/e2e/perf-helpers.ts, tsk-daring-hurdle-kicks), so a red there is
# a real virtualization regression, never runner noise.
gate "web e2e: smoke + keyboard-nav + virtualization perf (vite dev server, mock API)" \
  npm run e2e -w @fmd/web

gate "web e2e: visual regression (per-page x per-theme fixtures, zero threshold)" \
  npm run e2e:visual -w @fmd/web

# The committed artifacts must already reflect the fresh replay
# (generation is byte-stable); a diff means a committed artifact went
# stale. docs/COMPAT.md: the human-readable tracker. docs/corpus-report.json:
# the machine report (per-module/per-expression pass rates) — the same
# bytes corpus-live.test.ts golden-pins.
corpus_gate() {
  npm run corpus
  if ! git diff --exit-code -- docs/COMPAT.md docs/corpus-report.json; then
    echo "corpus gate FAILED: docs/COMPAT.md / docs/corpus-report.json are stale (regenerated content differs from the committed artifacts)"
    return 1
  fi
}
gate "corpus (full seed replay vs FPC oracle; >=99% + zero undocumented mismatches)" corpus_gate

gate "e2e phase-2 (bootstrap-watch + main: compose stack, or the process twin without docker)" \
  bash scripts/e2e.sh

gate "e2e phase-3 (download gate: enqueue → WS progress → pack → library → cancel/resume → retry)" \
  bash scripts/e2e.sh --phase3

if [[ "$LIVE_SMOKE" == "1" ]]; then
  echo "==> live defaults check (--live: HEAD-verify curated default catalogs against real FMD2-DB)"
  npm run test:live
  echo "==> live smoke (--live: rotating nightly sample; external network — never in unattended CI)"
  npx tsx server/tools/smoke/run.ts --live
fi

if [[ "$KEEP_GOING" == "1" ]]; then
  echo "==> gate summary (--keep-going)"
  printf '  %s\n' "${GATE_RESULTS[@]}"
  if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
    {
      echo "### Gate battery (scripts/ci.sh --keep-going)"
      echo
      echo "| result | gate |"
      echo "|---|---|"
      for r in "${GATE_RESULTS[@]}"; do
        echo "| ${r%%  *} | ${r#*  } |"
      done
    } >> "$GITHUB_STEP_SUMMARY"
  fi
  if [[ "$GATES_FAILED" != "0" ]]; then
    echo "==> CI gate FAILED: $GATES_FAILED gate(s) red"
    exit 1
  fi
fi

echo "==> CI gate passed"
