# Evidence — First-run onboarding flow [salted-pintail-shines]

Owner-directed post-v0.3.2 polish: the deliberately-minimal welcome flow
(the API token and the check cadence are NOT part of it, per owner review).
All gate numbers below were re-derived from on-disk artifacts and direct
exit-code echoes in this session.

## What shipped

### Server — the ONE completion-flag endpoint (the only server touch)

- `server/src/api/schemas.ts` — `OnboardingStatusSchema` (`{completed:
  boolean}`) rides `SettingsResponseSchema` as the `onboarding` group;
  `OnboardingCompleteRequestSchema` is `z.literal(true)` — the only legal
  write body (one-way: no un-complete; re-running setup from Settings never
  resets it).
- `server/src/api/services.ts` — `SettingsService.getOnboardingStatus()` +
  `completeOnboarding()` + the `setOnboardingLive(seed, sink)` assembly
  seam (the webhook posture: seed never fires the sink).
- `server/src/api/app.ts` — `PUT /api/settings/onboarding` (zod at the
  boundary, response re-parsed through `SettingsResponseSchema`).
- `server/src/runtime/assembly.ts` — app_settings row `onboarding.completed`
  (JSON boolean) seeds the flag; every PUT write-backs.
- `server/src/api/openapi.ts` + `routes.ts` — the route doc; snapshot +
  generated web client regenerated in the same change.

### Web — orchestration + the entry surface (no new state machines)

- `web/src/components/onboarding/FirstRunCard.tsx` — the entry card on the
  inbox EMPTY state ("Choose your sites"; open → `?welcome=1&step=sites`,
  skip → the same one-way flag write; a hint, never a gate).
- `web/src/components/onboarding/OnboardingFlow.tsx` — the three steps,
  URL-as-truth (`?step=sites|files|notify`, invalid → sites); step links
  are keyboard-reachable anchors with `aria-current="step"`; the heading
  takes focus on every step transition.
  - Step 1: curated starter set (the SAME verified-live ids as
    `DEFAULT_BOOTSTRAP_CATALOGS`, registry-joined so retired ids drop out)
    + searchable installer over the enabled registry; Install provisions
    each selected MISSING catalog through the EXISTING `POST
    /api/sync/catalog/:id` (installed sites skipped; `no-catalog`
    honest + non-fatal), then seeds the preferred-sites allowlist
    (append-only union, the picker's one-decision posture); dead sites dim
    (opacity + AvailabilityChip, never disabled); the FMD2 import escape
    hatch links `#/settings?section=import`.
  - Step 2: display-only — `<FMD_WEB_DATA_DIR>/library/<series>/` with the
    deployment-level honesty note, the settings-served format default
    (cbz), the rendered example filename `0004 Ch.002.2.cbz`
    (`exampleChapterFileName`, the frozen `%NUMBERING% %CHAPTER%.<ext>`
    convention), one cadence line → Settings → Favorites.
  - Step 3: the embedded webhook surface (url + optional secret +
    test-send) over the EXISTING endpoints; the form PUTs the CURRENT
    event toggles so a flow save never resets operator mutes; Skip =
    Finish.
  - FINISH: flag set → navigate Browse → paste box focused (new
    focus-only channel in `state/paste-url-arm.ts`, beside the arm
    channel) + follow-your-first-series toast.
- `web/src/components/onboarding/WebhookNotifyForm.tsx` — the embedded
  settings surface.
- `web/src/pages/InboxPage.tsx` — `?welcome=1` takes the page (tabs/feed
  suspend); the card renders on the empty NEW view only while
  `onboarding.completed === false` (settings error → hidden, never a
  gate).
- `web/src/pages/SettingsPage.tsx` — "Run setup" header action (re-entry
  regardless of the flag); `?section=import` deep-linkable via
  `HIDDEN_SECTION_IDS` (no nav chip → no settings-nav visual change).
- `web/src/api/hooks.ts` — `useCompleteOnboarding`,
  `useUpdateWebhookSettings`, `useTestWebhook` (all over the generated
  client).

## Gates (all via node_modules/.bin per D1 §8.1; npx is broken)

- `tsc -b tsconfig.json` — **exit 0** (clean).
- Repo-wide `eslint .` — **exit 0** (clean).
- `npm run contract:check` — **OK, 0 mismatches**.
- FULL `vitest run` — **265 files / 2564 passed | 3 skipped | 0 failed,
  exit 0** (`--no-file-parallelism` after one ERR_IPC_CHANNEL_CLOSED
  worker-pool crash — the documented environment-pressure precedent,
  790eebf; the crashed run had zero failing tests at death). New suites:
  `server/test/api/settings-onboarding.test.ts` 5/5 (group default false,
  PUT round-trip, one-way validation 400s, idempotent completion, live
  seam seed/sink semantics) and `web/test/onboarding-flow.test.tsx` 27/27
  (flag gating incl. error/archive/non-empty, card actions, step order +
  URL truth, close-without-completing, starter-set render + dimming,
  search narrowing, install provisions missing catalogs only + seeds the
  allowlist, no-catalog non-fatal, import escape hatch, continue-without-
  installing purity, files-peek render + settings tracking, webhook
  full-group save with current toggles + test-send, finish + skip-notify
  both set the flag and land Browse, Settings re-entry).
- OpenAPI snapshot — regenerated (`API_OPENAPI_SNAPSHOT=write vitest run
  server/test/api/openapi.test.ts` → 6/6 green after regen); the generated
  web client regenerated from it (`openapi-typescript`).
- Custom gates — `design-gate.sh`, `no-chapter-number-parsing-gate.sh`,
  `no-channel-adapters-mutate.sh`, `engine-boundary-gate.sh`: **all exit
  0**.
- E2E (fixture-mocked, Playwright via node_modules/.bin):
  - `onboarding.spec.ts` — desktop **2/2**, mobile **2/2** (the happy
    path: empty inbox → card → flow → one seeded catalog install through
    the real per-site endpoint → allowlist seed → files peek (example
    filename asserted) → finish → flag PUT → Browse + focused paste box →
    reload shows NO card (stateful settings mock: false until the PUT) →
    Settings re-entry re-opens → close returns the feed without the card;
    plus the card-skip-sets-the-flag leg).
  - Full desktop project — **83 passed | 1 failed**: `perf.spec.ts:63`
    (Settings virtualized-scroll flake). **Pre-existing, A/B-proven**: the
    identical failure reproduces on the PRISTINE tree (my changes stashed
    — same test, same assertion, 1 failed | 1 passed), and it is one half
    of the v0.3.2 release-notes charter-exempt Settings perf pair
    (perf.spec.ts:63 + perf-mobile.spec.ts:68, retries, documented
    signature).
  - Full mobile project — **37 passed | 1 failed**:
    `perf-mobile.spec.ts:68` — the OTHER half of the same documented
    exempt pair, same class.
  - Visual — the 4 settings fixtures regenerated (settings-dark/light +
    settings-mobile-dark/light) for the "Run setup" header action, via the
    documented reviewed-update flow (`--update-snapshots`); the visual
    suite is **32/32** green after regen (zero-tolerance).
- NOT run here (documented): the docker/compose e2e phases and the corpus
  replay belong to the release lane's full ci.sh pass (no engine, corpus
  or pipeline touch in this story).

## Staging

Committed via explicit pathspecs ONLY (the same-worktree coordination
precedent): the sibling lanes' uncommitted files sitting in this shared
worktree (`web/dist-web/*`, `.review-*`, `.merge_file_*`, `.handoff-*`,
`docs/UX-AUDIT.md`) are untouched. No release tag (D1 §8.5 — tagging is
the release story's act alone).
