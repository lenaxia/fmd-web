# Evidence — Install progress identical everywhere (R6) [tsk-obscure-drifter-orders]

The P1 finding F-2 (docs/UX-WORKFLOWS.md, the cozy-piano-verifies closeout):
ONE install action = ONE progress experience — the row-level action had
been unified (`InstallCatalogCore` + the shared `progressToast`), but two
surfaces still carried bespoke install-progress UX:

1. the site-browse **auto-provision** (open a catalog-less site → the
   automatic `POST /api/sync/catalog/:id`) ran the bespoke
   `ProvisionToast` component — its own 'Preparing <site>…' opener, its
   own machine→toast projection, its own settle copy;
2. the onboarding installer's alignment was bound to the merge story
   (`tsk-weathered-marsh-generates`, landed first — the prerequisite).

## What this story landed

**The bespoke provision toast is DELETED** (`web/src/components/ProvisionToast.tsx`
— gone from the tree; no reference remains). The auto-provision path in
`web/src/pages/BrowsePage.tsx` now rides the ONE shared experience
(`web/src/components/catalog/install-progress.tsx`):

- the SAME opener: `startInstallToast(siteName)` →
  "Installing the <site> site catalog…";
- the SAME WS phase vocabulary: the page's own provision-machine
  subscription is mirrored through the shared `<InstallProgressWatch machine=…>`
  (no second socket), advancing the toast through
  "<site>: Downloading the site's list…" with the determinate bar;
- the SAME REST settle: `settleInstallToast(…)` / `failInstallToast(…)`
  from the POST resolution — "<site> catalog installed" | "ready" |
  "FAILED" | the no-catalog taxonomy — the REST resolution is the
  authoritative settle on every surface;
- cancel/leave-view withdraws the toast WITHOUT a verdict
  (`dismissInstallToast`) — the request stays idempotent; a late
  completion only flips the chip. Kept deliberately: it is the cancel
  posture, not a second terminal.

**Every install surface now imports the shared module** (the wiring pin):

| Surface | Entry | Presentation |
|---|---|---|
| Settings registry row action | `InstallCatalogCore` (`web/src/components/settings/InstallCatalogButton.tsx`) | shared module |
| Settings registry re-sync sibling | `ResyncCatalogButton` (`web/src/pages/SettingsPage.tsx`) | shared module (same opener/phase/terminal family) |
| Browse site picker / scope specific list | `SiteRow` → `InstallCatalogButton`/`Core` | shared module |
| Onboarding installer (welcome step 'sites') | shared `SiteRow` rows, the row-level action (`web/src/components/onboarding/OnboardingFlow.tsx`) | shared module |
| Site-browse auto-provision | `BrowsePage` provision effect | shared module (this story's change) |

The whole-registry sync actions (POST /api/sync/all — "Catalog sync
running…/complete: N") stay a separate action class with their own copy,
by the documented gate design; the per-site availability Check
("Checking <site>…") is not an install.

## The pins (acceptance criteria)

**AC1 — one shared code path, grep-gated:**
`web/test/install-progress-gate.test.ts` (3 tests, green) walks web/src's
TypeScript AST for USER-VISIBLE text only (string literals, template
spans, JSX text — comments are syntax trivia and invisible, so the R6
docs quoting the copy never false-positive) and fails if any file other
than `components/catalog/install-progress.tsx` carries install-progress
copy (the opener, the WS phases, the terminals, AND the retired bespoke
families — 're-syncing…', 'preparing <site>…' — so a regression to the
deleted UX is a drift). The second leg pins the wiring (every install
surface imports the module; the onboarding flow imports SiteRow, never
its own install machinery).

**AC2 — onboarding rows are the shared SiteRow with the row-level
install:** `OnboardingFlow.tsx` renders `SiteRow` for both the starter
list and the search list (same chips: `CatalogStateChip`,
`AvailabilityChip`, `CapabilityBadges`); `SiteRow` carries
`InstallCatalogButton`/`InstallCatalogCore` wherever `!catalogInstalled`
— pinned by the gate's wiring leg, `web/test/onboarding-flow.test.tsx`
(32 tests) and e2e surface B.

**AC3 — cross-surface e2e parity:** `web/e2e/install-progress-parity.spec.ts`
declares the expected strings ONCE (opener / WS phase / REST terminal)
and asserts them through the one `expectInstallProgressParity` helper on
BOTH surfaces — A: the settings hand-off (search exclusion → 'Install
site catalogs' → the registry's row action, ending in the R5
return-to-origin) and B: the onboarding installer (welcome flow's sites
step, the SAME row action on the shared SiteRow). Frame control is
explicit (WS mock records hellos; the test pushes the phase frames; the
REST settle is delayed so the phase toast is deterministically
observable). Green under BOTH projects (desktop + mobile).

**AC4 — full gates green via node_modules/.bin** (this session,
2026-12-04, the shared worktree state carrying this story's edits):

| Gate | Command | Result |
|---|---|---|
| typecheck | `node_modules/.bin/tsc -b tsconfig.json` | exit 0 |
| lint | `node_modules/.bin/eslint .` | exit 0 (clean) |
| unit + integration | `node_modules/.bin/vitest run --no-file-parallelism` | 277 files — 2640 passed, 3 skipped, 0 failed |
| e2e — desktop full sweep | `playwright test --project=desktop` | **88 passed**, 1 skipped, 1 flaky-passed-on-retry (the documented search-scope load flake, config-comment disposition) |
| e2e — parity spec (AC3) | `playwright test e2e/install-progress-parity.spec.ts` | 2 passed (desktop) + 2 passed (mobile) |
| e2e — affected (onboarding, site-picker-smoke, settings-parity) | desktop | 19 passed |
| e2e — affected mobile (onboarding, parity, site-install-handoff; mobile-parity, touch-audit, perf-mobile) | mobile | 6 + 28 passed |
| visual | `playwright test -c playwright.visual.config.ts` | **32/32** match the committed (regenerated) fixtures |

Visual baselines: the settings fixtures (light/dark × desktop/mobile)
were regenerated with the merge story's registry changes and re-verified
stable here — no new visual drift from this story (the toast is
transient, not a fixture surface).

## Carry note

The story's first claim (session mossy-rosemary-picnics) died mid-verify
in a provider outage (repeated 429 "No deployments available" — its lease
lapsed unanswered, never a work failure; eslint and visual were already
green there). This claim re-verified the whole tree from scratch: every
gate above was re-run in THIS session on the current worktree state,
and the docs/CHANGELOG closeout is this session's.

No API changes, no UX redesign — presentation unification only, per the
charter.
