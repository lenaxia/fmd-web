# Evidence — tsk-cozy-piano-verifies (UX workflow redesign)

**What this document is.** The stage-completion verification record for
`tsk-cozy-piano-verifies` — the UX workflow redesign story chartered
against the owner's v0.4.1 live pain ("The UX is way too confusing. It
is not clear how to enable a site … multiple ways to list all sites").
The story's five prior workers died mid-flight; their compounded,
uncommitted work was verified, completed, and landed by the lane's
deliberately-small closeout `tsk-verdant-crown-rushes` (commit
`02d7b43`) and its six filed follow-up lanes. This document records —
against the CURRENT main tree — that every acceptance criterion of the
story's charter is met, and that the full gate battery is green at
verification time. Read with
[UX-WORKFLOWS.md](UX-WORKFLOWS.md) (the story's contract deliverable,
whose §D/§E carry the per-requirement landing map).

## Provenance (who landed what)

| Charter deliverable | Landed by | Commit |
|---|---|---|
| docs/UX-WORKFLOWS.md (inventory, W1–W8, I1–I7, R1–R7, filed findings) + R1–R5 P0 implementation | `tsk-verdant-crown-rushes` (the closeout, landing the dead lane's verified work) | `02d7b43` |
| I4 — 6-destination nav (Library folds under Downloads) | `tsk-surging-deckhand-recants` | `80c4544` |
| F-1 — onboarding welcome flow + webhook settings UI merged, aligned to the shared surfaces | `tsk-weathered-marsh-generates` | `2721666` |
| F-6 / R7 — actioned empty states + the AST gate | `tsk-remote-papaya-folds` | `e308c91` |
| F-2 / R6 — ONE install-progress experience everywhere + its gates | `tsk-obscure-drifter-orders` | `2c44582`, `0037ef3` |
| F-5 / I1 — one-concept-one-word sweep + the AST gate | `tsk-pallid-lumber-plumbs` | `a8a4281` |
| F-4 / I3 — registry mirror-group ×N signal | `tsk-verdant-henna-pearls` | `87a1965` (+ `48dd41d` mobile fix) |

No release tag was cut by any lane of this story (D1 §8.5); the
`v0.4.2` tag is the release lane's own act (`9f1ec47`/`cff2e21`).

## Acceptance-criteria verification (this claim, 2026-12-05)

1. **docs/UX-WORKFLOWS.md committed** — present on main (committed in
   `02d7b43`): §A page/section inventory with per-page verdicts, §B the
   eight canonical workflows as ordered page sequences, §C the seven
   invariants, §D the R1–R7 testable requirements map, §E the P1/P2
   findings with their filed story IDs. **MET.**
2. **Exclusion messaging carries its remedy** —
   `web/src/components/catalog/UnionSearchChips.tsx`: both the small
   per-site chip list AND the collapsed summary mode render
   `InstallCatalogsHandoff` ("Install site catalogs"); the per-site
   chips themselves navigate to
   `#/settings?section=websites&catalog=missing&from=<origin>` with
   `q=<siteName>` pre-searched. Empty-state and transfer-dialog
   hand-offs verified in `web/test/site-install-handoff.test.tsx`
   (8/8). Structurally enforced by the grep/AST gate
   `web/test/exclusion-remedy-gate.test.ts` (2/2) — no exclusion
   component without a remedy link can land. **MET.**
3. **One canonical site-management surface** — the Settings sites
   registry is the promoted surface; `web/src/components/SiteRow.tsx`
   is the one shared row (registry + picker + scope specific-list),
   with name-dedupe (`dedupeModulesByName`,
   `web/src/state/site-management.ts`) and the same chips
   (`CatalogStateChip`, `AvailabilityChip`, `CapabilityBadges`)
   everywhere; the scope selector's and the site picker's **Manage
   sites** affordances LINK to it (`siteManagementQuery`, `from`
   riding) — verified by `web/test/site-management.test.ts` (7/7) and
   the hand-off suite. **MET.**
4. **Row-level Install catalog + return-to-origin + one progress
   experience** — `web/src/components/settings/InstallCatalogButton.tsx`
   renders the row-level action wherever `!catalogInstalled`;
   return-to-origin (`from` rides every settings URL write; auto-return
   on settled installs; manual Return always present) is pinned by
   e2e `web/e2e/site-install-handoff.spec.ts` **2/2 desktop AND 2/2
   mobile** (round trip + manual exit); install progress identity is
   gated by `web/test/install-progress-gate.test.ts` and e2e
   `web/e2e/install-progress-parity.spec.ts` **2/2 desktop AND 2/2
   mobile** (settings hand-off and onboarding installer, identical
   strings). **MET.**
5. **Empty states, filed findings, gates, commit shape** —
   `web/test/empty-state-action-gate.test.ts` (2/2) hard-gates the
   watched empty-state families to one named next action; P1/P2
   findings F-1…F-6 are filed with story IDs in UX-WORKFLOWS.md §E
   (all six now resolved by their lanes); gates below; the landings
   are long-form commits; no release tag by this lane. **MET.**

## Gates (all via `node_modules/.bin` per D1 §8.1; run 2026-12-05)

| Gate | Result |
|---|---|
| `tsc -b` (repo root, web+server) | CLEAN, exit 0 |
| `eslint .` (repo-wide) | CLEAN, exit 0 |
| `vitest run` (full battery) | **277/277 files, 2640 passed \| 3 skipped \| 0 failed** (412 s) |
| e2e `site-install-handoff.spec.ts` — desktop | 2/2 (round trip + manual exit) |
| e2e `site-install-handoff.spec.ts` — mobile | 2/2 |
| e2e `install-progress-parity.spec.ts` — desktop | 2/2 |
| e2e `install-progress-parity.spec.ts` — mobile | 2/2 |
| visual regression (`playwright.visual.config.ts`) | 32/32, zero-tolerance, no baseline drift |
| lane gate suites (exclusion-remedy, empty-state-action, site-vocabulary, install-progress, site-management, site-install-handoff, primary-nav) | 7 files / 30 tests, all green |

**Flake disposition (the first full `vitest run`):** one run showed 2
failed tests in `server/test/jobs/checkpoint.test.ts` (the WAL
checkpoint-stall drill — readers/writer timing under full-suite
parallel load). That suite is untouched by this lane (last
`server/src/jobs` change predates the UX batch) and passes
deterministically in isolation (3 consecutive 6/6 runs) and on the
full-suite re-run above (0 failed). Load flake, not a regression; no
action taken.

## Story-specific gate re-runs (why e2e coverage suffices)

The affected e2e surface for this charter is the hand-off/progress
family plus the visual fixtures regenerated by the landings; the full
desktop+mobile battery (`scripts/e2e.sh` compose phases, corpus
replay) belongs to the release lane's `ci.sh` pass and ran green on
the `v0.4.2` tag (its release-notes/evidence record).
