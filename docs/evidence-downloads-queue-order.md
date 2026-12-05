# Evidence — Downloads queue display ladder (tsk-obscure-manger-paints)

Story: the v0.4.3 owner-reported live pain — the download queue "doesn't
surface the active downloads to the top — it doesn't seem to be
ordered" (the list assembled in raw creation/id order; a running
download buried under newer rows as the queue grew).
Date: 2026-12-05. Status: implementation complete; ready for review.
Implement commit: `4fe53ff` (long-form message; no release tag).

## Shipped

- **The ladder, defined once** — `@fmd/contract` `schemas.ts`:
  `jobDisplayTier` / `jobDisplayKey` / `compareJobDisplayKeys` /
  `compareJobsByDisplayLadder` over a structural input every job
  projection satisfies (wire `Job`, API `JobRecord`, SQLite lane rows
  with epoch-ms stamps). Ladder: **running > failed > paused (held
  queued) > queued/retry > terminal (done/cancelled)**; within a tier
  newest transition first (`updatedAt`, createdAt fallback, then 0);
  job id DESC as the final tiebreak — a total order, no tie left to map
  insertion order.
- **Server pages by it** (the API returns a page, not the set — the
  data flow demanded server-side ordering so a running row lands on
  page 1 however deep its creation id sits):
  - `server/src/api/services.ts` (in-memory twin): ladder sort +
    composite keyset cursor `{t, u, id}` (boundary = strictly after
    the previous page's last row in ladder order); stale `{id}`-format
    cursor → typed 400 `invalid jobs cursor`.
  - `server/src/runtime/download-lane.ts` (SQLite lane): the same
    composite scheme, replacing the bare-id base64url cursor; keyset
    stability under concurrent inserts preserved (pagination test
    untouched and green).
  - Wire SCHEMA unchanged; OpenAPI `/api/jobs` route description now
    states the ladder (snapshot + `web/src/api/openapi.d.ts`
    regenerated, description-only; drift tests green).
- **Web re-sorts live** — `web/src/state/jobs-order.ts`
  (`dedupeJobsById` + `sortJobsForDisplay` over the contract
  comparator) wired into `DownloadsPage`: WS patches re-sort the
  rendered rows between refetches (a job finishing drops down, a
  queued job starting lifts to the top — no refetch). `dedupeJobsById`
  also closes the pre-existing assembly hazards (WS prepend hits every
  loaded page; a state flip can re-tier a row across a page boundary).
  `eventJobToWire` now carries `paused`/`failureKind` so a held row
  keeps its tier across live patches (pinned in ws-contract-drift).
- **Optional chip row**: already shipped by the downloads-parity lane
  (state chips + date windows, URL-as-truth) — deliberately not
  duplicated.
- Docs: UX-PARITY.md drag-reorder row + downloads-parity evidence file
  name the ladder (the stale `priority DESC, id ASC` claim replaced);
  CHANGELOG Unreleased entry added.

## Verification (all gates via `node_modules/.bin` — npx broken here)

- `tsc -b tsconfig.json` (whole tree) — clean.
- `eslint .` — clean.
- `vitest run --no-file-parallelism` — **282 files, 2680 passed /
  3 skipped / 0 failed / 0 uncaught errors** (a full-parallel run
  shows 1 teardown race in `install-progress.test.tsx` that reproduces
  byte-identically on the unmodified tree — pre-existing).
- Contract drift-check (`tsx scripts/contract-drift-check.ts`) — 0
  mismatches.
- Playwright: `downloads-parity` desktop **5/5** (incl. the new
  ordering spec), `download-flow` + `smoke` desktop green,
  `mobile-parity` (downloads touch journey) green, the whole visual
  suite (32 fixtures) green — zero fixture drift (mobile-first rows
  untouched, order only).

### The pins

- **Ladder + tiebreaks over a seeded mixed-state queue**:
  - `contract/test/jobs-display-ladder.test.ts` — tier mapping (held
    queued = tier 2, retry = waiting, done/cancelled = history),
    updatedAt→createdAt fallback, id tiebreak, strict-total-order
    property, permutation determinism.
  - `server/test/api/jobs.test.ts` — 8-row mixed-state queue over
    HTTP: full ladder `['6','2','8','3','4','5','7','1']` (running
    first incl. an equal-timestamp id tiebreak; the running row with
    the OLDEST id and OLDEST transition lifted from LAST to second),
    3-page cursor walk over the ladder, state-flip re-order
    (done→failed jumps above every live row), stale `{id}` cursor →
    400.
  - `server/test/runtime/download-lane.test.ts` — the ladder over REAL
    §7.1 transitions (queued→running, running→failed,
    running→done, a held create) on the frozen-clock harness advanced
    per step: the running row created FIRST renders first; the keyset
    walk lands exactly on the ladder; the equal-tick pair breaks by
    id.
  - `web/test/downloads-order.test.tsx` — the page renders the seeded
    queue (REST answers in the OLD raw order, running LAST) in exact
    ladder order `['7','1','2','3','4','6','5','8']`; the comparator
    sort is non-mutating; dedupe keeps one row per id.
- **Live state-flip re-sort (WS)**: `web/test/downloads-order.test.tsx`
  drives a real `event` frame through the stubbed socket — the running
  job finishing drops below everything still moving and a queued job
  starting lifts to the top, with the REST call count UNCHANGED
  (cache-patch re-sort, not a refetch).
- **e2e**: `web/e2e/downloads-parity.spec.ts` 'queue ordering
  (v0.4.3)' — the owner's literal case (the running download is the
  OLDEST row, answered by the mock in the old raw order — LAST)
  renders first with its `downloading` badge on top; full rendered
  order asserted `['1','2','4','6','5','3']`.
