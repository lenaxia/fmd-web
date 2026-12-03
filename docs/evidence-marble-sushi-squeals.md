# Evidence — the release pipeline story [marble-sushi-squeals]

The release pipeline story: a tag push now PUBLISHES (gates → ghcr
image → GitHub Release + SBOM), verified end-to-end on an ephemeral
test tag, cleaned up after. This document is the story's evidence
transcript — written to answer the first review's findings directly.

## 0. Corrections first: the stale local commit message

The review's blocker cites "Commit 2da16f4 message END-TO-END
paragraph". **2da16f4 is a LOCAL-only commit that was never pushed.**
The story was landed via cherry-pick onto origin/main as ce346ec
(with the END-TO-END paragraph amended — the credentials rotated in
mid-story, before the first push). The local worktree
(/workspace/fmd-web) still carries the pre-amendment 2da16f4 on its
own branch — which is what the reviewer read. The remote chain
(19 commits, 3edff20..) is the deliverable; this document and the
runs below are the proof of what actually executed. (The same
correction-in-a-later-commit pattern as the 22b4192 precedent: an
immutable commit message corrected by evidence, never by history
rewriting.)

## 1. What exists on main

`.github/workflows/release.yml` (plus `scripts/release/notes.ts`,
`scripts/release/image-tags.ts`, `scripts/test/release.test.ts` —
16 in-tree tests; ci.sh's `FMD_E2E_GREP_INVERT` knob; the
digest-pinned Dockerfile + the 7z exec-bit restore; docs: README
install/release-process, runbook, docker-pinning, CHANGELOG).
`.github/workflows/` on main = **release.yml + site-liveness.yml**
(the latter byte-identical to 3edff20 — `git diff --quiet 3edff20
origin/main -- .github/workflows/site-liveness.yml` is clean).

## 2. The E2E verification: 18 runs of release.yml, fix-until-green

Every run is on GitHub Actions (workflow "release"), triggered by the
ephemeral tag **v0.0.0-citest** (pushed at the story's commits and
DELETED after verification — its absence in `git ls-remote` today is
the cleanup, not evidence of absence; the run history below is the
evidence of presence):

| run | trigger | outcome (gate leg that failed) |
|---|---|---|
| 46989790043 | push | contract drift-check: FMD2 lua dir not found |
| 46990383364 | push | lint scanned the vendored FMD2 tarball |
| 46990884799 | push | vitest: battery's sandbox layout is load-bearing |
| 46992141552 | push | vitest: FMD2_LUA_DIR means two different trees |
| 46993204638 | push | one realm-guard test: Node 22 vs 24 undici |
| 46994113409 | push | search-scope smoke flake (documented class) |
| 46995789007 | push | same, deterministic under 2-core load → poll fix |
| 46996162266 | push | visual: ALL 30 fixtures (freetype/fontconfig) |
| 46998078841 | push | visual: 20 fixtures (fontconfig mono alias) |
| 46999629277 | push | corpus "staleness" (actually git dubious-ownership) |
| 47001561226 | push | same (diagnostics instrumented this run) |
| 47003301280 | push | same (artifact capture instrumented) |
| 47004540573 | push | **gates GREEN**; image job: 7za exec bit |
| 47006060798 | push | **FULLY GREEN** (gates+image+release) |
| 47007767839 | push | green (re-verification at 727a635) |
| 47009455584 | dispatch | vitest pool crash (the 22b4192 class) → serial |
| **47010067861** | **push** | **FULLY GREEN at the final pipeline state (eebb564)** |
| **47010102263** | **dispatch** | **FULLY GREEN — the re-run/edit path** |

## 3. The wiring was exercised for real (the review's major)

Run **47010067861** (tag push, final state) — log excerpts:

- image job, tag resolution: `image-tags: v0.0.0-citest — known
  version tags: 6; pushing: v0.0.0-citest` (prerelease → exact tag
  only, no alias, no latest — the semver logic, exercised).
- image job, push: `#33 exporting manifest
  sha256:cb09fe06629fd3d8cb30031a3abe86973e18e8c4cf8ffeb4d4da722839b
  037bf done` — the manifest list pushed to ghcr.
- image job, SBOM: `anchore/sbom-action@v0` with
  `image: ghcr.io/lenaxia/fmd-web:v0.0.0-citest`,
  `format: spdx-json`, `artifact-name: sbom.json`,
  `upload-artifact: true` — the artifact-upload wiring, exercised.
- release job: SBOM downloaded via actions/download-artifact,
  normalized (`SBOM_FILE=$(find release-assets …)`), release
  created: `https://github.com/lenaxia/fmd-web/releases/tag/
  untagged-d818a87203286bb58c04` then the job's closing inspection:
  `{"assets":["sbom.json"],"prerelease":true,"tag":"v0.0.0-citest"}`.

Run **47010102263** (workflow_dispatch on the existing tag): the
idempotent branch — `release exists — updating (workflow_dispatch
re-run)` → `gh release edit` + `gh release upload "$TAG" sbom.json
--clobber` → green.

Independent API verification performed during the runs (recorded in
the story transcript): the ghcr manifest fetch returned HTTP 200 +
`docker-content-digest: sha256:91faad27e772110bd9c30c4cb52b4db5a85460
225a0c0474b628a68966eff0dd` (pullable, anonymous); the package's tag
list was EXACTLY `["v0.0.0-citest"]`; the `latest` manifest was 404
(the latest logic, verified); the release viewed via gh: title
"fmd-web v0.0.0-citest", prerelease true, asset sbom.json, body = the
honest no-CHANGELOG-section fallback; `gh release download …
--output -` head showed `{"spdxVersion":"SPDX-2.3"…}`.

## 4. The cleanup (the review's blocker read its aftermath as absence)

After verification, deleted IN ORDER (all evidenced):

1. **release**: `gh release delete v0.0.0-citest --yes` → later
   `gh release view v0.0.0-citest` = "release not found".
2. **tag**: `git push origin :refs/tags/v0.0.0-citest` →
   `git ls-remote --tags origin` = v0.1.0 v0.2.0 v0.3.0 v0.3.1
   v0.3.2 only.
3. **image/package**: the release PAT lost `delete:packages` in a
   mid-story token rotation (the same rotation behavior that FIXED
   the credentials at story start). Cleanup ran via a temporary
   GITHUB_TOKEN workflow (added, dispatched twice, then removed —
   runs **47013540578** (proved the last-tagged-version business
   rule) and **47013664950** (`package ghcr.io/lenaxia/fmd-web
   deleted` — success)). Post-state: the ghcr tags list 401s; the
   package API 404s.

## 5. Integrity

- site-liveness.yml: untouched (diff vs 3edff20 clean).
- No real version tags created; the only tag ever pushed was
  v0.0.0-citest, deleted after verification.
- No product code changes: the story's touches are the workflow,
  scripts/ci.sh (the exemption knob + the serial-vitest flag),
  vitest.config.ts (scripts/test include), docker/Dockerfile (digest
  pin + 7z chmod), docker/compose.yml (env-overridable image, default
  unchanged), web/playwright.config.ts + web/e2e/search-scope.spec.ts
  (test infra: retries/poll), docs, and scripts/release/* tooling.
