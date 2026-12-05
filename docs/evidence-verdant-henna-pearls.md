# Evidence — the sites registry's mirror-group signal (×N)

**Story:** tsk-verdant-henna-pearls — UX-WORKFLOWS R3/I3 follow-up (the
`tsk-verdant-crown-rushes` closeout's F-4 filing): the Settings sites
registry — the canonical site-management surface — renders one row PER
MODULE id, so ~350 of the live registry's 454 catalog-less mirror
modules read as unrelated rows; the pickers collapse them (×N) but the
registry had no grouping signal.
**Date:** 2026-12-04 · **Stage:** in_progress → in_review

## Summary

The registry keeps its per-mirror management granularity deliberately
(enable / configure / resync / install are per-module actions and stay
per-row — no rows are collapsed, no behavior changes, no URL changes).
The gap was presentational, and the fix is the pickers' OWN vocabulary:
**every same-name row now carries the ×N mirror-count annotation**
(SiteRow's existing `mirrors` prop — the same component, the same glyph
the Browse site picker and the scope selector's specific list render on
their name-deduped representative).

The count is computed by a new pure helper, `mirrorCountsByName`, over
the **FULL registry** — never the filtered view. That choice is the
affordance's composition contract: a facet (catalog=missing, language,
setup, availability) narrows which rows render but never rewrites a
site's mirror count — `×3` on the two catalog-less MangaPark rows under
`?catalog=missing` says the site HAS three mirrors (registry truth, not
view truth; a ×2 would claim the site lost a mirror).

## The change (files this story owns)

- `web/src/state/site-management.ts` — `mirrorCountsByName(modules)`:
  name → count over the whole registry (pure, exported; module
  docstring bullet added alongside `dedupeModulesByName`).
- `web/src/pages/SettingsPage.tsx` — the registry row model carries
  `mirrorCount`; `ModuleRow` passes it to SiteRow's `mirrors` prop
  (registry rows are still the shared SiteRow — R3's one-row-component
  invariant). Computed once per render over `list` (the unfiltered
  registry), attached during the (category, name)-sorted row build.
- `web/test/settings-registry-mirror-groups.test.tsx` — the registry-level
  unit coverage (below).
- `web/e2e/settings-parity.spec.ts` — the e2e pin (below).
- `web/e2e/visual.spec.ts` + `web/e2e/visual/fixtures/linux/settings*.png`
  — the settings fixtures now ship a same-name mirror group (three
  MangaPark ids: one catalog ready, two missing — the production skew)
  so the affordance is locked by the committed screenshots; the four
  settings fixtures (desktop/mobile × dark/light) regenerated via the
  reviewed-update flow.
- `docs/UX-WORKFLOWS.md` — I3 marked RESOLVED, R3's status cell and the
  §A Settings—Sites row updated, F-4 marked resolved.
- `CHANGELOG.md` — Unreleased entry.

## Acceptance criteria → evidence

1. **Visible mirror-group signal; per-module controls unchanged and
   still per-row** — the ×N annotation renders on every same-name row
   (`web/test/settings-registry-mirror-groups.test.tsx`: three rows,
   three `×3` annotations, each inside its own `#module-row-<id>`;
   unique names carry none). Per-id anchors asserted per row:
   `#enabled-<id>`, `resync-catalog-<id>` (installed mirror only),
   `install-catalog-<id>` (missing mirrors only); toggling one mirror's
   enable checkbox PUTs exactly `{enabled:false}` to
   `/api/modules/<that id>` — management granularity never collapsed.
2. **Composes with the facets; URL vocabulary untouched** — unit: under
   a seeded `#/settings?catalog=missing` only the two catalog-less
   mirrors render and the annotation stays `×3` (the FULL-registry
   count); an English chip click pushes the pre-existing
   `#/settings?lang=English` (no new params). e2e: the same chip + URL
   assertions run against the real dev server.
3. **Registry-level unit coverage** — the new
   `settings-registry-mirror-groups.test.tsx` (4 tests): signal on every
   same-name row / none on uniques; per-id controls + the one-id PUT;
   catalog=missing composition with registry-truth counts; language
   facet + URL vocabulary.
4. **Gates** — below.

## The contrast pin (e2e)

The last e2e leg pins the I3 contract in one shot against the SAME
mocked registry: the Browse site picker (`#/browse?sites=1`)
name-dedupes MangaPark to ONE site row carrying ×3 — the registry keeps
all three module rows, each wearing ×3. Picker = one row per name;
registry = every module row + the group signal.

## Gates (via /workspace/fmd-web/node_modules/.bin — npx bypassed)

- **web tsc** — `tsc -p web/tsconfig.json --noEmit`: 0 errors on the
  settled tree (during the run the shared tree transiently carried
  another lane's mid-edit `BrowsePage.tsx`/`install-progress.tsx`
  errors; they resolved while this story's files never produced one).
- **eslint** — clean on every file this story touches.
- **vitest (affected)** —
  `settings-registry-mirror-groups` + `settings-websites-facets` +
  `site-management` + `settings-bootstrap` + `site-install-handoff` +
  `site-picker` + `site-picker-preferred`: **7 files, 50 tests, all
  green**; second batch `parity-sweep-ui` + `settings-token-accounts` +
  `attention-page` green (2 `mobile-parity` failures traced to the
  concurrent lane's `BrowsePage.tsx` mid-edit, not this story — that
  file is not in this diff and the failures vanished once their edit
  settled).
- **settings e2e** — `playwright test -c playwright.config.ts
  e2e/settings-parity.spec.ts`: this story's new spec green (2.9 s).
  Two PRE-EXISTING specs in the same file failed during the shared
  window for the same concurrent-lane reasons (the I1 sweep's
  `Disable all modules → sites` aria-label rename with the spec not yet
  updated in their lane; the R6 lane's `install-progress` toast
  integration mid-landing) — both in files/labels this story never
  touched, both independent of the ×N change (their registries have
  unique names, so the annotation never renders there).
- **visual** — `playwright.visual.config.ts -g settings
  --update-snapshots` regenerated the four settings fixtures (exactly
  those four changed: `git status`), then the ZERO-tolerance comparison
  run passes. A DOM probe against the same mock confirms the three ×3
  annotations render in-viewport at screenshot time.

## Concurrency note

This story landed on a shared working tree with three sibling lanes
in flight (I1 vocabulary sweep, I4 nav consolidation, R6/onboarding).
Files this story owns are disjoint from theirs except
`SettingsPage.tsx` (their additive imports/labels + this story's
mirror-count wiring coexist in the file); the evidence above scopes
every gate result to this story's diff.
