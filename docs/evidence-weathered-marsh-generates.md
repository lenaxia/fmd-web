# Evidence — Land the archived first-run lane [tsk-weathered-marsh-generates]

The P1 finding (docs/UX-WORKFLOWS.md, the cozy-piano-verifies closeout): the
first-run ONBOARDING welcome flow (1bcc24b, salted-pintail-shines) lived ONLY
on the local branch `archive/sibling-2da16f4` — never an ancestor of main,
v0.4.0, or v0.4.1 — while the v0.4.0 release-notes bullet described it (the
bullet 727a635 called smuggled reappeared in 9830f16 without the code). On
main: first-run was the bootstrap banner + empty inbox, and the webhook
server/API (98915be) had no settings UI — API-only.

## The merge decision (explicit, per the charter)

**DECISION: MERGE — as a content-carry commit onto main.** Reasoning:

1. **The debt is only closed by landing the code.** The charter's outcome is
   main carrying the welcome flow and the webhook settings UI so the
   release-notes claim is no longer ahead of the code. A no-merge decision
   leaves F-1 open and v0.4.0's bullet permanently describing a phantom.
2. **A literal `git merge` is impossible in this shared dirty worktree.** The
   merge must update working files (SettingsPage, InboxPage, hooks,
   playwright.config, fixtures…) that carry sibling lanes' UNCOMMITTED edits
   (the I1 copy sweep and the I3/R6 lanes' live work — the exact-worktree
   coordination this repo documents); git refuses to merge over local changes
   it would overwrite, and reverting sibling lanes' in-flight work is not
   this story's to do.
3. **The branch's history is already partially landed.** The lane's other two
   commits (2898d36 excluded-chips collapse, 2da16f4 release pipeline) landed
   on main as cherry-picks (the release lane's amended ce346ec lineage —
   ab0ad1e/5c19677 record the corrupted-relay history). A true merge would
   re-record their stale versions of shared files (search code the OOM fix
   rewrote, release files the v0.4.1 hotfix retargeted) and then need the
   exact hand-resolution the carry performs anyway.
4. **The alignment requirement rewrites the installer regardless.** The
   charter resolves conflicts in favor of the closeout's shared surfaces:
   the branch's bespoke checkbox-and-batch installer does not survive the
   merge (its rows become the shared SiteRow with row-level Install, its
   progress becomes the R6 seam). A merge commit's resolved tree would be
   the carry's tree in substance.

**Provenance preserved:** the branch ref `archive/sibling-2da16f4` and 1bcc24b
stay untouched as the provenance record; this doc, the commit message, and
the CHANGELOG [Unreleased] entry cite them. The flow rides [Unreleased] for
the next release (no tag — tagging is the release story's act alone, D1 §8.5).

## What lands (the carry, resolved toward the closeout's shared surfaces)

**Server — the ONE completion-flag seam (additive; no other server change):**
- `PUT /api/settings/onboarding` (app.ts, zod at the boundary; routes.ts doc),
  `OnboardingStatusSchema` on the settings group + the one-way
  `OnboardingCompleteRequestSchema` (`z.literal(true)`, schemas.ts),
  `SettingsService.getOnboardingStatus/completeOnboarding` + the
  `setOnboardingLive` seed/sink seam (services.ts), the app_settings
  `onboarding.completed` row + write-back (runtime/assembly.ts). The
  OpenAPI snapshot + the generated web client regenerated in the same change
  (openapi.snapshot.json, web/src/api/openapi.d.ts, hooks.ts:
  `useCompleteOnboarding`, `useUpdateWebhookSettings`, `useTestWebhook`).

**Web — orchestration only, every action an existing seam:**
- `FirstRunCard` on the EMPTY inbox (flag-gated, a hint never a gate; Skip =
  the same one-way flag write); `?welcome=1` takes the page for the flow.
- `OnboardingFlow` — the three steps as URL truth (`?step=sites|files|notify`,
  invalid → sites; plain-link step nav, `aria-current="step"`, heading takes
  focus on transitions). FINISH: flag set → Browse → paste box focused (the
  focus-only channel beside the arm channel in paste-url-arm.ts;
  PasteUrlAdd consumes it — the one consumer hunk staged from that file).
- **ALIGNMENT (I3/R4):** the sites step renders the SHARED `SiteRow` (same
  identity block + chips as every site list; name-deduped search via the
  shared `dedupeModulesByName`) with the row-level **Install catalog** action
  wherever the catalog is missing — the branch's bespoke picker rows and
  batch-Install UI are GONE. The preferred-sites star is the allowlist seam.
- **ALIGNMENT (R6 seam):** the flow's installs ride the ONE install-progress
  experience (`web/src/components/catalog/install-progress.tsx`: the shared
  opener/phase/terminal copy table, WS phase vocabulary, REST settle) through
  the shared `InstallCatalogCore` (`InstallCatalogButton.tsx` rewritten onto
  it — same exports/props, so every consumer is untouched).
- **The webhook settings form's permanent home:** `WebhookNotifyForm` gains a
  `surface` prop; `#/settings?section=webhook` is a VISIBLE Settings section
  (nav chip + deep-linkable anchor) mounting the SAME component the flow's
  step 3 embeds — webhook config is no longer API-only/flow-only.
- Settings gains the "Run setup" header action (re-entry regardless of the
  flag) + the `?section=import` deep-link validation (HIDDEN_SECTION_IDS);
  `web/test/helpers.tsx`'s FULL_SETTINGS gains the webhook + onboarding
  groups (the mock every settings-rendering unit test reads);
  `web/playwright.config.ts` adds `onboarding` to both projects' testMatch
  (the R6 lane's `install-progress-parity` token present in the working
  tree stays working-tree-only, with its uncommitted spec).
- e2e fixtures: the inbox empty-by-default mock, the stateful onboarding
  group (completed by default so unrelated specs never see the card), the
  per-site catalog provision echo.

## Disclosures (shared-worktree coordination, the I4/granite-crown precedent)

- **The failed R6 lane's seam is absorbed, its remaining scope is not.**
  `tsk-obscure-drifter-orders` (R6) failed attempts-exhausted mid-flight
  (10:41) with its shared install-progress seam uncommitted in this worktree.
  The onboarding alignment REQUIRES that seam (the flow's rows install
  through `InstallCatalogCore` → install-progress), so this commit lands the
  seam core: install-progress.tsx, the InstallCatalogButton rewrite, the
  additive `progressToast.dismiss`, and their 17-test suite. NOT landed
  (left working-tree-only for the re-armed R6 lane): the BrowsePage
  auto-provision unification and the ProvisionToast deletion.
- **Surgical staging of shared files.** `SettingsPage.tsx`,
  `docs/UX-WORKFLOWS.md`, and `CHANGELOG.md` are committed as
  HEAD+this-story's-huns (the sibling lanes' hunks in those files — the I1
  copy sweep, the I3 registry mirror groups, the I1/I3 CHANGELOG entries —
  remain working-tree-only for their own commits). Every other file in the
  commit is this story's alone (verified by diff review: the onboarding
  files, the server carry, hooks/snapshot/d.ts, paste-url-arm, InboxPage,
  fixtures, playwright.config, install-progress + its tests are purely
  additive/this-lane's).
- **The settings PNG fixtures are whole-file artifacts regenerated against
  the shared tree** (the documented reviewed-update flow,
  `--update-snapshots=changed`): the 4 settings shots embed the sibling
  lanes' uncommitted settings changes (I1 'Sites' copy, I3 ×N mirror
  annotation) alongside this story's Webhook section + Run setup action —
  their landing regenerates (last regen wins, same tree; the I4 posture).
- **A transient e2e red during the window, fixed by a sibling mid-run:**
  settings-parity's resync-toast assertion briefly expected the pre-R6 copy
  while the tree's resync (the dead lane's uncommitted rewrite) emits the R6
  copy; the I1 lane updated the assertion mid-window and the spec went
  12/12 green. Two site-picker-smoke failures in the same batch were load
  flakes (green in isolation, the documented retry class).

## Gates (all via node_modules/.bin per D1 §8.1; npx is broken)

Run on the shared tree (this repo's posture for shared-worktree lanes):
- `tsc -b tsconfig.json` — **exit 0**.
- `eslint` on every touched TS file — **0 errors, 0 warnings**.
- `npm run contract:check` — **OK, 0 mismatches**.
- FULL `vitest run --no-file-parallelism` (the documented pool-crash
  remedy) — **275 files / 2635 passed | 3 skipped (pre-existing
  conditional skips) | 0 failed, exit 0** (the file/test count includes
  the sibling lanes' in-flight UNCOMMITTED test files that live in
  this shared worktree — I1's `site-vocabulary-gate`, I3's
  `settings-registry-mirror-groups`, R7's empty-state additions — the
  count grew by one file / three tests over the lane's first run for
  exactly that reason). This story's suites within it:
  `web/test/onboarding-flow.test.tsx` **31/31** (flag gating incl.
  error/archive/non-empty, card actions + skip, step order + URL truth +
  fallback, close-without-completing, shared-row rendering + dimming +
  data-catalog, row-level Install ONLY where missing, search narrowing +
  name-dedupe, install provisions through the shared machinery, star =
  allowlist seam, no-catalog honest + non-fatal, import escape hatch,
  continue-purity, files peek + settings tracking, webhook full-group save
  + test-send, finish + skip-notify both set the flag, Settings re-entry,
  **the webhook Settings home: chip + section + deep-link + full-group
  save**), `server/test/api/settings-onboarding.test.ts` **5/5**,
  `web/test/install-progress.test.tsx` **17/17** (the seam: one copy table,
  phase messages/percent, terminal taxonomy incl. no-catalog, toast
  lifecycle, WS phase advance + dedup, externally-owned machine, unmount
  purity).
- E2E (fixture-mocked, Playwright against the running vite; the
  re-verified runs behind every number below):
  - `onboarding.spec.ts` — **4 passed** (desktop 2/2, mobile 2/2). The
    happy path: empty inbox → card → flow (`?welcome=1&step=sites` URL
    truth) → the SHARED SiteRow starter set (dims the dead starter via
    data-unavailable) → **row-level** Install provisions through the
    real per-site endpoint → the R6 terminal toast copy → the star
    seeds the allowlist → Continue (never install-gated) → files peek
    (example filename asserted) → the embedded webhook form → finish →
    flag PUT → Browse + focused paste box → reload shows NO card (the
    stateful settings mock) → Settings re-entry re-opens → close
    returns the feed → `?section=webhook` renders the form's permanent
    home. Plus the card-skip-sets-the-flag leg.
  - Affected batch (smoke + site-picker-smoke + settings-parity +
    arrival-experience + paste-url-add + site-install-handoff +
    onboarding): **43 passed | 9 skipped | 0 failed** (the desktop
    project over all seven + the mobile project over its
    testMatch-matched three; the skips are the documented
    desktop-only/mobile-only conditional legs).
  - Mobile batch (search-home + mobile-parity + touch-audit):
    **41 passed | 1 skipped | 0 failed**.
- **Visual: 32/32 zero-tolerance green** after regenerating the 4
  settings fixtures (settings-dark/light + settings-mobile-dark/light)
  via the reviewed-update flow for this story's Webhook section + Run
  setup action (see the PNG disclosure below).
- **The commit's standalone consistency** (beyond the shared tree):
  verified in an isolated worktree checked out at this commit (a
  symlinked node_modules, so no shared-tree file leaks in) — `tsc -b`
  exit 0 and the story's unit suites green there (see the command log
  below).
- NOT run here (documented): the docker/compose e2e phases and the
  corpus replay belong to the release lane's full ci.sh pass (no
  engine or corpus touch in this story).

## Staging

Committed via explicit index staging ONLY (the same-worktree
coordination precedent). The shared text files — `SettingsPage.tsx`,
`PasteUrlAdd.tsx`, `CHANGELOG.md`, `docs/UX-WORKFLOWS.md`,
`web/playwright.config.ts` — are committed as HEAD + exactly this
story's hunks (each staged blob constructed from HEAD's content plus
this story's edits and placed with hash-object/update-index, so the
sibling lanes' hunks in those files — the I1 copy sweep, the I3 mirror
groups, the R6 resync rewrite, the R7 empty-state rows, the I1/I3
CHANGELOG + UX-WORKFLOWS entries, R6's config token — remain
working-tree-only for their own commits, verified by staging-side
diffs); every other file in the commit is this story's alone,
whole-file staged. The sibling lanes' uncommitted files (their copy
sweep, mirror groups, auto-provision unification, standalone gates,
`.review-*`, `web/dist-web/*`) are untouched and remain
working-tree-only. No release tag (D1 §8.5 —
tagging is the release story's act alone).

## Isolated-worktree verification (the command log)

The commit's tree was materialized pre-commit (`git write-tree` +
`git commit-tree` on the staged index — no branch movement) and
checked out into a detached worktree at `/tmp/opencode/verify` with a
symlinked `node_modules` (zero shared-tree file leakage):

- `node_modules/.bin/tsc -b tsconfig.json` — **exit 0** (the staged
  SettingsPage/PasteUrlAdd/CHANGELOG/UX-WORKFLOWS/playwright.config
  blobs compile standalone — no sibling hunk is a dependency).
- `node_modules/.bin/vitest run web/test/onboarding-flow.test.tsx
  web/test/install-progress.test.tsx
  server/test/api/settings-onboarding.test.ts` — **3 files / 53
  passed | 0 failed** (31 + 17 + 5).
- `node_modules/.bin/vitest run web/test/settings-bootstrap.test.tsx
  web/test/proxy-settings.test.tsx web/test/site-picker.test.tsx
  web/test/browse-provision.test.tsx` — **4 files / 28 passed |
  0 failed** (the surgical SettingsPage renders + behaves at this
  commit without the sibling lanes' hunks).
